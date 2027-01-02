import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  analyzeAllCommand,
  createChildAnalyzer,
  forwardedAnalyzeArgs,
  type AnalyzeAllDeps,
} from '../../src/cli/analyze-all.js';
import {
  STORAGE_PATH_ENV,
  STORAGE_ROOT_ENV,
  defaultStoragePath,
  resolveStoragePath,
  storagePathFromRoot,
} from '../../src/storage/storage-resolver.js';

const ORIGINAL_EXIT_CODE = process.exitCode;
const ORIGINAL_STORAGE_PATH = process.env[STORAGE_PATH_ENV];

beforeEach(() => {
  delete process.env[STORAGE_PATH_ENV];
});

afterEach(() => {
  process.exitCode = ORIGINAL_EXIT_CODE;
  if (ORIGINAL_STORAGE_PATH === undefined) delete process.env[STORAGE_PATH_ENV];
  else process.env[STORAGE_PATH_ENV] = ORIGINAL_STORAGE_PATH;
});

function deps(overrides: Partial<AnalyzeAllDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const runs: { path: string; args: readonly string[] }[] = [];
  const base: AnalyzeAllDeps = {
    listRepos: async () => [],
    pathExists: () => true,
    needsSkipGit: () => false,
    runAnalyze: async (path, args) => {
      runs.push({ path, args });
      return 0;
    },
    forwardedArgs: ['--force'],
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...overrides,
  };
  return { deps: base, out, err, runs };
}

describe('gitnexus analyze --all', () => {
  it('drops the command name, --all and an explicit path from forwarded flags', () => {
    expect(forwardedAnalyzeArgs(['node', 'cli', 'analyze', '--all', '--force'])).toEqual([
      '--force',
    ]);
    expect(
      forwardedAnalyzeArgs(
        ['node', 'cli', 'analyze', '--all', '/repo', '--embeddings', '0'],
        '/repo',
      ),
    ).toEqual(['--embeddings', '0']);
    expect(forwardedAnalyzeArgs(['node', 'cli', 'analyze', '--force', '--all'])).toEqual([
      '--force',
    ]);
  });

  it('re-analyzes every registry entry in order, skipping missing paths', async () => {
    const missing = '/gone/repo';
    const succeeded = ['/work/one', '/work/two'];
    const {
      deps: d,
      runs,
      out,
      err,
    } = deps({
      listRepos: async () => [
        { name: 'one', path: succeeded[0] },
        { name: 'gone', path: missing },
        { name: 'two', path: succeeded[1] },
      ],
      pathExists: (repoPath) => repoPath !== missing,
      runAnalyze: async (path, args) => {
        runs.push({ path, args });
        return 0;
      },
    });

    await analyzeAllCommand(undefined, { all: true }, d);

    expect(runs).toEqual([
      { path: '/work/one', args: ['--force'] },
      { path: '/work/two', args: ['--force'] },
    ]);
    expect(out.some((line) => line.includes('Skipping gone'))).toBe(true);
    expect(out.at(-1)).toContain('2 succeeded, 1 skipped, 0 failed');
    expect(err).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('passes --skip-git to registered folders without a .git root', async () => {
    const { deps: d, runs } = deps({
      listRepos: async () => [
        { name: 'git-repo', path: '/work/git-repo' },
        { name: 'plain-folder', path: '/work/plain-folder' },
      ],
      needsSkipGit: (repoPath) => repoPath === '/work/plain-folder',
    });

    await analyzeAllCommand(undefined, { all: true }, d);

    expect(runs).toEqual([
      { path: '/work/git-repo', args: ['--force'] },
      { path: '/work/plain-folder', args: ['--force', '--skip-git'] },
    ]);
  });

  it('does not duplicate --skip-git when it was forwarded globally', async () => {
    const { deps: d, runs } = deps({
      listRepos: async () => [{ name: 'plain-folder', path: '/work/plain-folder' }],
      needsSkipGit: () => true,
      forwardedArgs: ['--force', '--skip-git'],
    });

    await analyzeAllCommand(undefined, { all: true }, d);

    expect(runs).toEqual([{ path: '/work/plain-folder', args: ['--force', '--skip-git'] }]);
  });

  it('honors the parsed --skip-git option for every repository', async () => {
    const { deps: d, runs } = deps({
      listRepos: async () => [{ name: 'git-repo', path: '/work/git-repo' }],
      needsSkipGit: () => false,
      forwardedArgs: [],
    });

    await analyzeAllCommand(undefined, { all: true, skipGit: true }, d);

    expect(runs).toEqual([{ path: '/work/git-repo', args: ['--skip-git'] }]);
  });

  it('continues after a failing repository and exits non-zero', async () => {
    const {
      deps: d,
      runs,
      out,
      err,
    } = deps({
      listRepos: async () => [
        { name: 'bad', path: '/work/bad' },
        { name: 'good', path: '/work/good' },
      ],
      runAnalyze: async (path, args) => {
        runs.push({ path, args });
        return path === '/work/bad' ? 1 : 0;
      },
    });

    await analyzeAllCommand(undefined, { all: true }, d);

    expect(runs.map((r) => r.path)).toEqual(['/work/bad', '/work/good']);
    expect(out.at(-1)).toContain('1 succeeded, 0 skipped, 1 failed');
    expect(err.some((line) => line.includes('Failed bad'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('prints the not-indexed hint when the registry is empty', async () => {
    const { deps: d, out, runs } = deps();
    await analyzeAllCommand(undefined, { all: true }, d);
    expect(runs).toEqual([]);
    expect(out.length).toBe(2);
    expect(out.join('\n')).toContain('gitnexus analyze');
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses a path or --watch combined with --all', async () => {
    const pathCase = deps();
    await analyzeAllCommand('/some/repo', { all: true }, pathCase.deps);
    expect(pathCase.err.join('\n')).toContain('--all cannot be combined with a path');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    const watchCase = deps();
    await analyzeAllCommand(undefined, { all: true, watch: true }, watchCase.deps);
    expect(watchCase.err.join('\n')).toContain('--all cannot be combined with --watch');
    expect(process.exitCode).toBe(1);
    expect(watchCase.runs).toEqual([]);
  });

  it('continues after a real child spawn error and analyzes the next repository', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-analyze-all-'));
    try {
      const okScript = path.join(dir, 'ok.mjs');
      writeFileSync(okScript, 'process.exit(0);');
      const okAnalyzer = createChildAnalyzer({ execArgv: [], argv: ['node', okScript] });
      const missingExec = createChildAnalyzer({ execPath: path.join(dir, 'no-such-node') });
      const runs: string[] = [];
      const out: string[] = [];
      const err: string[] = [];
      const { deps: d } = deps({
        listRepos: async () => [
          { name: 'broken', path: '/work/broken' },
          { name: 'good', path: '/work/good' },
        ],
        runAnalyze: (repoPath, args) => {
          runs.push(repoPath);
          return repoPath === '/work/broken'
            ? missingExec(repoPath, args)
            : okAnalyzer(repoPath, args);
        },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });

      await analyzeAllCommand(undefined, { all: true }, d);

      expect(runs).toEqual(['/work/broken', '/work/good']);
      expect(err.some((line) => line.includes('Failed broken'))).toBe(true);
      expect(out.at(-1)).toContain('1 succeeded, 0 skipped, 1 failed');
      expect(process.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a shared --name when analyzing every repository', async () => {
    for (const forwardedArgs of [['--force', '--name', 'alias'], ['--name=alias']]) {
      process.exitCode = undefined;
      const { deps: d, runs, err } = deps({ forwardedArgs });

      await analyzeAllCommand(undefined, { all: true }, d);

      expect(err.join('\n')).toContain('--all cannot be combined with --name');
      expect(runs).toEqual([]);
      expect(process.exitCode).toBe(1);
    }
  });

  it('rejects GITNEXUS_STORAGE_PATH before starting a bulk run', async () => {
    const saved = process.env[STORAGE_PATH_ENV];
    process.env[STORAGE_PATH_ENV] = path.join(os.tmpdir(), 'gitnexus-shared-index');
    try {
      let listed = false;
      const {
        deps: d,
        runs,
        err,
      } = deps({
        listRepos: async () => {
          listed = true;
          return [
            { name: 'one', path: '/work/one' },
            { name: 'two', path: '/work/two' },
          ];
        },
      });

      await analyzeAllCommand(undefined, { all: true }, d);

      expect(err.join('\n')).toContain(STORAGE_PATH_ENV);
      expect(err.join('\n')).toContain(STORAGE_ROOT_ENV);
      expect(listed).toBe(false);
      expect(runs).toEqual([]);
      expect(process.exitCode).toBe(1);
    } finally {
      if (saved === undefined) delete process.env[STORAGE_PATH_ENV];
      else process.env[STORAGE_PATH_ENV] = saved;
    }
  });

  it('resolves isolated storage paths for two repositories in one bulk run', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-analyze-all-storage-'));
    const savedHome = process.env.GITNEXUS_HOME;
    const savedPath = process.env[STORAGE_PATH_ENV];
    const savedRoot = process.env[STORAGE_ROOT_ENV];
    try {
      const repoOne = path.join(dir, 'one');
      const repoTwo = path.join(dir, 'two');
      const home = path.join(dir, 'home');
      mkdirSync(repoOne);
      mkdirSync(repoTwo);
      mkdirSync(home);
      process.env.GITNEXUS_HOME = home;
      delete process.env[STORAGE_PATH_ENV];

      const bulkRun = async (): Promise<string[]> => {
        const resolved: string[] = [];
        const { deps: d } = deps({
          listRepos: async () => [
            { name: 'one', path: repoOne },
            { name: 'two', path: repoTwo },
          ],
          runAnalyze: async (repoPath) => {
            // Each child inherits this environment and resolves its own index.
            resolved.push(resolveStoragePath(repoPath));
            return 0;
          },
        });
        await analyzeAllCommand(undefined, { all: true }, d);
        return resolved;
      };

      delete process.env[STORAGE_ROOT_ENV];
      const repoLocal = await bulkRun();
      expect(repoLocal).toEqual([defaultStoragePath(repoOne), defaultStoragePath(repoTwo)]);
      expect(new Set(repoLocal).size).toBe(2);

      const root = path.join(dir, 'index-root');
      process.env[STORAGE_ROOT_ENV] = root;
      const rootSlots = await bulkRun();
      expect(rootSlots).toEqual([
        storagePathFromRoot(root, repoOne),
        storagePathFromRoot(root, repoTwo),
      ]);
      expect(new Set(rootSlots).size).toBe(2);
    } finally {
      if (savedHome === undefined) delete process.env.GITNEXUS_HOME;
      else process.env.GITNEXUS_HOME = savedHome;
      if (savedPath === undefined) delete process.env[STORAGE_PATH_ENV];
      else process.env[STORAGE_PATH_ENV] = savedPath;
      if (savedRoot === undefined) delete process.env[STORAGE_ROOT_ENV];
      else process.env[STORAGE_ROOT_ENV] = savedRoot;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops the bulk run after an interrupted child instead of starting the next one', async () => {
    const runs: string[] = [];
    const { deps: d, out } = deps({
      listRepos: async () => [
        { name: 'first', path: '/work/first' },
        { name: 'second', path: '/work/second' },
      ],
      runAnalyze: async (path) => {
        runs.push(path);
        return 130;
      },
      out: (line) => out.push(line),
    });

    await analyzeAllCommand(undefined, { all: true }, d);

    expect(runs).toEqual(['/work/first']);
    expect(process.exitCode).toBe(130);
  });

  it('forwards SIGINT to the running child and resolves only after it exits', async () => {
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(),
    });
    const beforeSigint = process.listeners('SIGINT').length;
    const beforeSigterm = process.listeners('SIGTERM').length;
    const analyzer = createChildAnalyzer({
      spawnFn: (() => child) as unknown as typeof import('node:child_process').spawn,
      execArgv: [],
      argv: ['node', 'cli'],
    });

    const result = analyzer('/work/repo', ['--force']);
    expect(process.listeners('SIGINT').length).toBe(beforeSigint + 1);
    expect(process.listeners('SIGTERM').length).toBe(beforeSigterm + 1);

    let settled = false;
    void result.then(() => {
      settled = true;
    });

    const sigint = process.listeners('SIGINT').at(-1) as () => void;
    const sigterm = process.listeners('SIGTERM').at(-1) as () => void;
    try {
      sigint();
      expect(child.kill).toHaveBeenCalledWith('SIGINT');
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      child.emit('exit', 130, null);
      await expect(result).resolves.toBe(130);
      expect(process.listeners('SIGINT').length).toBe(beforeSigint);
      expect(process.listeners('SIGTERM').length).toBe(beforeSigterm);
    } finally {
      process.removeListener('SIGINT', sigint);
      process.removeListener('SIGTERM', sigterm);
    }
    expect(process.listeners('SIGINT').length).toBe(beforeSigint);
    expect(process.listeners('SIGTERM').length).toBe(beforeSigterm);
  });

  it('surfaces a registry read failure instead of reporting an empty registry', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const { deps: d } = deps({
      listRepos: async () => {
        throw new Error('registry is corrupt');
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });

    await analyzeAllCommand(undefined, { all: true }, d);

    expect(err.join('\n')).toContain('registry is corrupt');
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});
