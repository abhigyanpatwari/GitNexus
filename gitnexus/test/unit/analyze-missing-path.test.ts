import '../helpers/mock-analysis-host.js';
/**
 * `gitnexus analyze <path>` must refuse a path that does not exist or is not
 * a directory. With --skip-git a mistyped path used to be created, receive
 * AGENTS.md / CLAUDE.md, and be registered as an empty indexed repository.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runFullAnalysisMock = vi.fn();
vi.mock('../../src/core/run-analyze.js', () => ({
  runFullAnalysis: runFullAnalysisMock,
}));

describe('analyze with a missing or non-directory path', () => {
  let temp: string;
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    temp = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-analyze-path-'));
    process.exitCode = undefined;
    runFullAnalysisMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(temp, { recursive: true, force: true });
    process.exitCode = originalExitCode;
  });

  it.each([[{ skipGit: true }], [{}]])(
    'refuses a path that does not exist (options %j) without creating it',
    async (options) => {
      const missing = path.join(temp, 'does-not-exist');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { analyzeCommand } = await import('../../src/cli/analyze.js');

      await analyzeCommand(missing, options);

      expect(process.exitCode).toBe(1);
      expect(log).toHaveBeenCalledWith(`  Path does not exist: ${missing}\n`);
      expect(existsSync(missing)).toBe(false);
      expect(runFullAnalysisMock).not.toHaveBeenCalled();
    },
  );

  it('reports a path below a file as missing', async () => {
    const file = path.join(temp, 'file.txt');
    writeFileSync(file, 'not a repository\n');
    const below = path.join(file, 'child');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(below, { skipGit: true });

    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledWith(`  Path does not exist: ${below}\n`);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
  });

  // Root can read any directory, and Windows has no POSIX modes.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names a permission error instead of calling the path missing',
    async () => {
      const locked = path.join(temp, 'locked');
      mkdirSync(path.join(locked, 'repo'), { recursive: true });
      chmodSync(locked, 0o000);
      try {
        const target = path.join(locked, 'repo');
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { analyzeCommand } = await import('../../src/cli/analyze.js');

        await analyzeCommand(target, { skipGit: true });

        expect(process.exitCode).toBe(1);
        expect(log).toHaveBeenCalledWith(`  Cannot access path (EACCES): ${target}\n`);
        expect(runFullAnalysisMock).not.toHaveBeenCalled();
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it('refuses a path that is a file', async () => {
    const file = path.join(temp, 'file.txt');
    writeFileSync(file, 'not a repository\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(file, { skipGit: true });

    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledWith(`  Not a directory: ${file}\n`);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
  });
});
