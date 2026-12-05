import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pruneBranchesCommand, type PruneBranchesResult } from '../../src/cli/registry-prune.js';
import {
  acquireAnalysisSlotLock,
  branchSlotGatePath,
} from '../../src/storage/analysis-slot-lock.js';
import { branchSlug } from '../../src/storage/branch-index.js';
import * as gitModule from '../../src/storage/git.js';
import { acquireIndexLock } from '../../src/storage/index-lock.js';
import {
  listRegisteredRepos,
  registerRepo,
  saveMeta,
  unregisterRepo,
  type RepoMeta,
} from '../../src/storage/repo-manager.js';
import * as staleModule from '../../src/storage/stale-branch-slots.js';
import { CLI_SPAWN_PREFIX } from '../helpers/cli-entry.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';

describe('registry prune-branches (#3332)', () => {
  let home: TestDBHandle;
  let fixture: TestDBHandle;
  let savedHome: string | undefined;
  let savedGitDir: string | undefined;
  let savedGitWorkTree: string | undefined;
  let savedGitIndexFile: string | undefined;
  let savedGitCommonDir: string | undefined;
  let savedLockBackend: string | undefined;
  let savedExitCode: typeof process.exitCode;

  beforeEach(async () => {
    home = await createTempDir('gitnexus-test-reg-prune-home-');
    fixture = await createTempDir('gitnexus-test-reg-prune-repo-');
    savedHome = process.env.GITNEXUS_HOME;
    savedGitDir = process.env.GIT_DIR;
    savedGitWorkTree = process.env.GIT_WORK_TREE;
    savedGitIndexFile = process.env.GIT_INDEX_FILE;
    savedGitCommonDir = process.env.GIT_COMMON_DIR;
    savedLockBackend = process.env.GITNEXUS_INDEX_LOCK_BACKEND;
    savedExitCode = process.exitCode;
    process.env.GITNEXUS_HOME = home.dbPath;
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    delete process.env.GIT_INDEX_FILE;
    delete process.env.GIT_COMMON_DIR;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = savedHome;
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
    if (savedGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = savedGitWorkTree;
    if (savedGitIndexFile === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = savedGitIndexFile;
    if (savedGitCommonDir === undefined) delete process.env.GIT_COMMON_DIR;
    else process.env.GIT_COMMON_DIR = savedGitCommonDir;
    if (savedLockBackend === undefined) delete process.env.GITNEXUS_INDEX_LOCK_BACKEND;
    else process.env.GITNEXUS_INDEX_LOCK_BACKEND = savedLockBackend;
    process.exitCode = savedExitCode;
    await fixture.cleanup();
    await home.cleanup();
  });

  async function seedBranches(
    opts: { deleted: string[]; live: string[]; unreadable?: string[] },
    repoDir = fixture.dbPath,
  ) {
    initGitRepo(repoDir);
    await fs.writeFile(path.join(repoDir, 'a.ts'), 'export const a = 1;\n');
    commitAll(repoDir, 'init');
    execFileSync('git', ['branch', '-M', 'main'], {
      cwd: repoDir,
      stdio: 'ignore',
      windowsHide: true,
    });

    const storagePath = path.join(repoDir, '.gitnexus');
    const meta = (branch: string, detached: boolean | undefined = false): RepoMeta => ({
      repoPath: repoDir,
      lastCommit: 'aaa',
      indexedAt: '2026-10-01T00:00:00.000Z',
      branch,
      ...(detached !== undefined ? { detached } : {}),
      stats: { files: 1, nodes: 1 },
    });

    await saveMeta(storagePath, meta('main'));
    await registerRepo(repoDir, meta('main'));

    const dirs: Record<string, string> = {};
    for (const branch of [...opts.deleted, ...opts.live]) {
      execFileSync('git', ['branch', branch], {
        cwd: repoDir,
        stdio: 'ignore',
        windowsHide: true,
      });
      await registerRepo(repoDir, meta(branch), { branch });
      const dir = path.join(storagePath, 'branches', branchSlug(branch));
      await saveMeta(dir, meta(branch));
      dirs[branch] = dir;
    }

    for (const branch of opts.deleted) {
      execFileSync('git', ['branch', '-D', branch], {
        cwd: repoDir,
        stdio: 'ignore',
        windowsHide: true,
      });
    }

    for (const branch of opts.unreadable ?? []) {
      await registerRepo(repoDir, meta(branch), { branch });
      const branchesDir = path.join(storagePath, 'branches');
      await fs.mkdir(branchesDir, { recursive: true });
      const fileSlot = path.join(branchesDir, branchSlug(branch));
      await fs.writeFile(fileSlot, 'not-a-dir');
      dirs[branch] = fileSlot;
    }

    return { repo: repoDir, storagePath, dirs };
  }

  it('dry-run reports stale branches without mutating disk or registry.json', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/gone'],
      live: ['feat/live'],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, dryRun: true, json: true });

    expect(result.registered).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.pruned).toEqual(['feat/gone']);
    expect(result.failed).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual(result);

    await expect(fs.access(dirs['feat/gone'])).resolves.toBeUndefined();
    const [entry] = await listRegisteredRepos();
    expect(entry.branches?.map((b) => b.branch).sort()).toEqual(['feat/gone', 'feat/live']);
  });

  it('prunes deleted branch slots for --repo while keeping live branches', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/gone'],
      live: ['feat/live'],
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.registered).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.pruned).toEqual(['feat/gone']);
    expect(result.skippedLive).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(process.exitCode).toBeUndefined();

    await expect(fs.access(dirs['feat/gone'])).rejects.toThrow();
    await expect(fs.access(dirs['feat/live'])).resolves.toBeUndefined();
    const [entry] = await listRegisteredRepos();
    expect(entry.branches?.map((b) => b.branch)).toEqual(['feat/live']);
  });

  it('returns cleanly for an unindexed repository', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo: fixture.dbPath, json: true });

    expect(result).toEqual({
      repoPath: path.resolve(fixture.dbPath),
      registered: false,
      dryRun: false,
      pruned: [],
      skippedLive: [],
      failed: [],
      probeFailed: [],
    });
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual(result);
  });

  it('ignores inherited GIT_DIR from another repository so live branches in --repo survive', async () => {
    const repoA = await createTempDir('gitnexus-test-reg-prune-other-');
    try {
      await seedBranches({ deleted: [], live: [] }, repoA.dbPath);
      const { repo: repoB, dirs: dirsB } = await seedBranches({
        deleted: [],
        live: ['feat/keep-b'],
      });
      process.env.GIT_DIR = path.join(repoA.dbPath, '.git');
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await pruneBranchesCommand({ repo: repoB, json: true });

      expect(result.pruned).toEqual([]);
      expect(result.failed).toEqual([]);
      await expect(fs.access(dirsB['feat/keep-b'])).resolves.toBeUndefined();
      const entries = await listRegisteredRepos();
      const entryB = entries.find((e) => e.path === repoB);
      expect(entryB?.branches?.map((b) => b.branch)).toEqual(['feat/keep-b']);
    } finally {
      await repoA.cleanup();
    }
  });

  it.each([true, false])(
    'reports a branch recreated before deletion (registered=%s)',
    async (registered) => {
      const { repo, dirs } = await seedBranches({
        deleted: ['feat/raced'],
        live: [],
      });
      if (!registered) await unregisterRepo(repo);
      const orig = gitModule.listLocalHeads;
      vi.spyOn(gitModule, 'listLocalHeads')
        .mockImplementationOnce((p, o) => orig(p, o))
        .mockReturnValueOnce(['main', 'feat/raced']);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await pruneBranchesCommand({ repo });

      expect(result.registered).toBe(registered);
      expect(result.pruned).toEqual([]);
      expect(result.skippedLive).toEqual(['feat/raced']);
      expect(process.exitCode).toBeUndefined();
      await expect(fs.access(dirs['feat/raced'])).resolves.toBeUndefined();
      const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(output).toContain('Skipped 1 live branch(es): feat/raced');
      expect(output).not.toContain('No stale branch indexes found.');
      expect(output).not.toContain('No GitNexus index found');
    },
  );

  it('records failed removals and sets process.exitCode = 1', async () => {
    const { repo } = await seedBranches({
      deleted: ['feat/fail'],
      live: [],
    });
    vi.spyOn(staleModule, 'removeBranchSlot').mockResolvedValueOnce({
      ok: false,
      emptiedBranchesDir: false,
      keptRegistry: true,
      error: new Error('rm failed'),
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual([]);
    expect(result.failed).toEqual([{ branch: 'feat/fail', error: 'rm failed' }]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual(result);
  });

  it('emits valid JSON with incomplete: true when git heads become unavailable mid-loop', async () => {
    const { repo } = await seedBranches({
      deleted: ['feat/a', 'feat/b'],
      live: [],
    });
    vi.spyOn(gitModule, 'listLocalHeads')
      .mockReturnValueOnce(['main'])
      .mockReturnValueOnce(['main'])
      .mockReturnValueOnce(null);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual(['feat/a']);
    expect(result.incomplete).toBe(true);
    expect(result.error).toBe('heads-unavailable');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual(result);
  });

  it('emits valid JSON and exits 1 when .git is missing pre-loop', async () => {
    const { repo } = await seedBranches({
      deleted: ['feat/gone'],
      live: [],
    });
    await fs.rm(path.join(repo, '.git'), { recursive: true, force: true });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual([]);
    expect(result.incomplete).toBe(true);
    expect(result.error).toBe('heads-unavailable');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual(result);
  });

  it('reports probe-failed branch slots in plain output instead of claiming none were found', async () => {
    const { repo } = await seedBranches({
      deleted: [],
      live: [],
      unreadable: ['feat/unreadable'],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo });

    expect(result.pruned).toEqual([]);
    expect(result.probeFailed).toEqual(['feat/unreadable']);
    expect(process.exitCode).toBe(1);
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toContain('Could not inspect 1 branch slot(s): feat/unreadable');
    expect(output).not.toContain('No stale branch indexes found.');
  });

  it('executes end-to-end via the CLI entrypoint', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/cli-gone'],
      live: [],
    });

    const proc = spawnSync(
      process.execPath,
      [...CLI_SPAWN_PREFIX, 'registry', 'prune-branches', '--repo', repo, '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, GITNEXUS_HOME: home.dbPath },
        windowsHide: true,
      },
    );

    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout) as PruneBranchesResult;
    expect(parsed.pruned).toEqual(['feat/cli-gone']);
    expect(parsed.failed).toEqual([]);
    await expect(fs.access(dirs['feat/cli-gone'])).rejects.toThrow();
    const [entry] = await listRegisteredRepos();
    expect(entry.branches).toBeUndefined();
  });

  it('fails closed when registry.json is corrupt instead of treating it as empty', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/gone'],
      live: [],
    });
    await fs.writeFile(path.join(home.dbPath, 'registry.json'), '{not-valid-json', 'utf8');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.incomplete).toBe(true);
    expect(result.pruned).toEqual([]);
    expect(result.error).toBeTruthy();
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual(result);
    await expect(fs.access(dirs['feat/gone'])).resolves.toBeUndefined();
  });

  it('fails closed when storage metadata repoPath does not match the checkout', async () => {
    const { repo, storagePath, dirs } = await seedBranches({
      deleted: ['feat/gone'],
      live: [],
    });
    await saveMeta(storagePath, {
      repoPath: path.join(home.dbPath, 'some-other-repo'),
      lastCommit: 'aaa',
      indexedAt: '2026-10-01T00:00:00.000Z',
      branch: 'main',
      stats: { files: 1, nodes: 1 },
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.incomplete).toBe(true);
    expect(result.pruned).toEqual([]);
    expect(result.error).toContain('does not match checkout');
    expect(process.exitCode).toBe(1);
    await expect(fs.access(dirs['feat/gone'])).resolves.toBeUndefined();
  });

  it('skips a slot whose index lock is held by an active analyzer', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/busy'],
      live: [],
    });
    const lock = await acquireIndexLock(dirs['feat/busy'], { timeoutMs: 100 });
    expect(lock.lockFree).not.toBe(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await pruneBranchesCommand({ repo, json: true });

      expect(result.pruned).toEqual([]);
      expect(result.skippedBusy).toEqual(['feat/busy']);
      expect(process.exitCode).toBe(1);
      await expect(fs.access(dirs['feat/busy'])).resolves.toBeUndefined();
      const [entry] = await listRegisteredRepos();
      expect(entry.branches?.map((b) => b.branch)).toEqual(['feat/busy']);
    } finally {
      lock.release();
    }
  });

  it('resolves and prunes a disposable linked worktree independently of its main checkout', async () => {
    const { repo: mainRepo, dirs: mainDirs } = await seedBranches({
      deleted: ['feat/main-gone'],
      live: [],
    });
    const wtHandle = await createTempDir('gitnexus-test-reg-prune-wt-');
    try {
      const wtDir = path.join(wtHandle.dbPath, 'wt');
      execFileSync('git', ['worktree', 'add', wtDir, '-b', 'wt-base'], {
        cwd: mainRepo,
        stdio: 'ignore',
        windowsHide: true,
      });
      const wtStorage = path.join(wtDir, '.gitnexus');
      const wtMeta = (branch: string): RepoMeta => ({
        repoPath: wtDir,
        lastCommit: 'bbb',
        indexedAt: '2026-10-01T00:00:00.000Z',
        branch,
        detached: false,
        stats: { files: 1, nodes: 1 },
      });
      await saveMeta(wtStorage, wtMeta('wt-base'));
      await registerRepo(wtDir, wtMeta('wt-base'));
      await registerRepo(wtDir, wtMeta('feat/wt-gone'), { branch: 'feat/wt-gone' });
      const wtSlotDir = path.join(wtStorage, 'branches', branchSlug('feat/wt-gone'));
      await saveMeta(wtSlotDir, wtMeta('feat/wt-gone'));

      vi.spyOn(console, 'log').mockImplementation(() => {});
      const result = await pruneBranchesCommand({ repo: wtDir, json: true });

      expect(result.pruned).toEqual(['feat/wt-gone']);
      expect(process.exitCode).toBeUndefined();
      await expect(fs.access(wtSlotDir)).rejects.toThrow();
      // Main checkout's stale slot must remain untouched.
      await expect(fs.access(mainDirs['feat/main-gone'])).resolves.toBeUndefined();
    } finally {
      execFileSync('git', ['worktree', 'prune'], {
        cwd: mainRepo,
        stdio: 'ignore',
        windowsHide: true,
      });
      await wtHandle.cleanup();
    }
  });

  it('holds the slot index lock across atomic slot rename before recursive removal', async () => {
    process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/held'],
      live: [],
    });
    const slotDir = dirs['feat/held'];
    let observedLockContention = false;
    let renamedTomb: string | null = null;
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(from)) === path.resolve(slotDir)) {
        await expect(acquireIndexLock(slotDir, { timeoutMs: 1, sweep: false })).rejects.toThrow();
        observedLockContention = true;
        renamedTomb = String(to);
      }
      return origRename(from, to);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(observedLockContention).toBe(true);
    expect(renamedTomb).not.toBeNull();
    expect(result.pruned).toEqual(['feat/held']);
    expect(process.exitCode).toBeUndefined();
    await expect(fs.access(slotDir)).rejects.toThrow();
    if (renamedTomb) {
      await expect(fs.access(renamedTomb)).rejects.toThrow();
    }
  });

  it('skips intentionally persisted detached labels while pruning stale branch refs', async () => {
    const { repo, storagePath, dirs } = await seedBranches({
      deleted: ['feat/stale-ref'],
      live: [],
    });
    const detachedLabel = 'release/detached-snapshot';
    const detachedDir = path.join(storagePath, 'branches', branchSlug(detachedLabel));
    const detachedMeta: RepoMeta = {
      repoPath: repo,
      lastCommit: 'bbb',
      indexedAt: new Date().toISOString(),
      branch: detachedLabel,
      detached: true,
    };
    await saveMeta(detachedDir, detachedMeta);
    await registerRepo(repo, detachedMeta, { branch: detachedLabel });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual(['feat/stale-ref']);
    expect(result.skippedDetached).toEqual([detachedLabel]);
    expect(process.exitCode).toBeUndefined();
    await expect(fs.access(dirs['feat/stale-ref'])).rejects.toThrow();
    await expect(fs.access(detachedDir)).resolves.toBeUndefined();
    const entries = await listRegisteredRepos();
    expect(entries[0]?.branches?.map((b) => b.branch)).toEqual([detachedLabel]);
  });

  it('skips a registry-only slot when its persistent branch gate lock is held', async () => {
    const { repo, storagePath, dirs } = await seedBranches({
      deleted: ['feat/reg-only-busy'],
      live: [],
    });
    await fs.rm(dirs['feat/reg-only-busy'], { recursive: true, force: true });
    const gatePath = branchSlotGatePath(storagePath, branchSlug('feat/reg-only-busy'));
    const gateLock = await acquireIndexLock(gatePath, { timeoutMs: 100, sweep: false });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await pruneBranchesCommand({ repo, json: true });

      expect(result.pruned).toEqual([]);
      expect(result.skippedBusy).toEqual(['feat/reg-only-busy']);
      expect(process.exitCode).toBe(1);
      const entries = await listRegisteredRepos();
      expect(entries[0]?.branches?.map((b) => b.branch)).toContain('feat/reg-only-busy');
    } finally {
      gateLock.release();
    }
  });

  it('fails closed during locked registry update if registry.json is corrupted concurrently', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/concurrent-corrupt'],
      live: [],
    });
    const registryFile = path.join(home.dbPath, 'registry.json');
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      const res = await origRename(from, to);
      if (path.resolve(String(from)) === path.resolve(dirs['feat/concurrent-corrupt'])) {
        await fs.writeFile(registryFile, '{corrupt-concurrent', 'utf8');
      }
      return res;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.branch).toBe('feat/concurrent-corrupt');
    expect(process.exitCode).toBe(1);
  });

  it('prunes the target repo even when process.env.GIT_DIR points to another repository', async () => {
    const otherHandle = await createTempDir('gitnexus-test-reg-prune-other-');
    try {
      initGitRepo(otherHandle.dbPath);
      await fs.writeFile(path.join(otherHandle.dbPath, 'other.ts'), 'export const o = 1;\n');
      commitAll(otherHandle.dbPath, 'other-init');
      const { repo, dirs } = await seedBranches({
        deleted: ['feat/env-isolated'],
        live: [],
      });
      process.env.GIT_DIR = path.join(otherHandle.dbPath, '.git');
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await pruneBranchesCommand({ repo, json: true });

      expect(result.pruned).toEqual(['feat/env-isolated']);
      expect(result.skippedLive).toEqual([]);
      expect(process.exitCode).toBeUndefined();
      await expect(fs.access(dirs['feat/env-isolated'])).rejects.toThrow();
    } finally {
      await otherHandle.cleanup();
    }
  });

  it('shares the same branch gate across a symlink alias of the repo', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/symlink-alias'],
      live: [],
    });
    const linkParent = await createTempDir('gitnexus-test-reg-prune-link-');
    const symlinkRepo = path.join(linkParent.dbPath, 'repo-alias');
    try {
      await fs.symlink(repo, symlinkRepo, process.platform === 'win32' ? 'junction' : 'dir');
      const symlinkSlot = path.join(
        symlinkRepo,
        '.gitnexus',
        'branches',
        branchSlug('feat/symlink-alias'),
      );
      const lock = await acquireAnalysisSlotLock(symlinkSlot, { timeoutMs: 100, sweep: false });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const result = await pruneBranchesCommand({ repo, json: true });
        expect(result.pruned).toEqual([]);
        expect(result.skippedBusy).toEqual(['feat/symlink-alias']);
        expect(process.exitCode).toBe(1);
        await expect(fs.access(dirs['feat/symlink-alias'])).resolves.toBeUndefined();
      } finally {
        lock.release();
      }
    } finally {
      await linkParent.cleanup();
    }
  });

  it('case-folds Windows storage paths in branchSlotGatePath', () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const upper = branchSlotGatePath('C:\\Repo\\Project\\.gitnexus', 'feat-slug');
      const lower = branchSlotGatePath('c:\\repo\\project\\.gitnexus', 'feat-slug');
      expect(upper).toBe(lower);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('preserves pre-upgrade unknown-provenance slots even after switching back to a branch, unless reclaimUnknown is set', async () => {
    const { repo, storagePath, dirs } = await seedBranches({
      deleted: ['feat/stale-before-upgrade'],
      live: [],
    });
    // Switch back to main with a new commit so HEAD is neither detached nor at the slot's commit.
    await fs.writeFile(path.join(repo, 'b.ts'), 'export const b = 2;\n');
    commitAll(repo, 'advance-main');

    const preUpgradeLabel = 'release/pre-upgrade-detached';
    const preUpgradeDir = path.join(storagePath, 'branches', branchSlug(preUpgradeLabel));
    const preUpgradeMeta: RepoMeta = {
      repoPath: repo,
      lastCommit: 'older-commit-sha',
      indexedAt: new Date().toISOString(),
      branch: preUpgradeLabel,
    };
    await saveMeta(preUpgradeDir, preUpgradeMeta);
    await registerRepo(repo, preUpgradeMeta, { branch: preUpgradeLabel });

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ''));
    });

    const dryResult = await pruneBranchesCommand({ repo, dryRun: true });
    expect(dryResult.pruned).toEqual(['feat/stale-before-upgrade']);
    expect(dryResult.skippedDetached).toEqual([preUpgradeLabel]);
    expect(logs.some((line) => line.includes(preUpgradeLabel))).toBe(true);

    const realResult = await pruneBranchesCommand({ repo, json: true });
    expect(realResult.pruned).toEqual(['feat/stale-before-upgrade']);
    expect(realResult.skippedDetached).toEqual([preUpgradeLabel]);
    expect(process.exitCode).toBeUndefined();
    await expect(fs.access(dirs['feat/stale-before-upgrade'])).rejects.toThrow();
    await expect(fs.access(preUpgradeDir)).resolves.toBeUndefined();

    // Explicit opt-in reclaims unknown pre-upgrade provenance slots.
    const optInResult = await pruneBranchesCommand({ repo, json: true, reclaimUnknown: true });
    expect(optInResult.pruned).toEqual([preUpgradeLabel]);
    await expect(fs.access(preUpgradeDir)).rejects.toThrow();
  });

  it('reconciles a leftover tombstone across two runs when both rm and restore fail on the first run', async () => {
    const { repo, storagePath, dirs } = await seedBranches({
      deleted: ['feat/two-run-tomb'],
      live: [],
    });
    const slotDir = dirs['feat/two-run-tomb'];
    const origRm = fs.rm.bind(fs);
    const origRename = fs.rename.bind(fs);
    let capturedTomb: string | null = null;

    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, opts) => {
      if (path.basename(String(target)).startsWith('.pruning-')) {
        capturedTomb = String(target);
        throw new Error('simulated EBUSY on tombstone');
      }
      return origRm(target, opts);
    });
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(from)).startsWith('.pruning-') && String(to) === slotDir) {
        throw new Error('simulated EACCES on restore');
      }
      return origRename(from, to);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // Run 1: rename out succeeds, rm fails, restore fails -> registry summary preserved.
    const run1 = await pruneBranchesCommand({ repo, json: true });
    expect(run1.pruned).toEqual([]);
    expect(run1.failed).toHaveLength(1);
    expect(run1.failed[0]?.branch).toBe('feat/two-run-tomb');
    expect(process.exitCode).toBe(1);
    expect(capturedTomb).not.toBeNull();
    if (capturedTomb) {
      await expect(fs.access(capturedTomb)).resolves.toBeUndefined();
    }
    await expect(fs.access(slotDir)).rejects.toThrow();
    expect((await listRegisteredRepos())[0]?.branches?.map((b) => b.branch)).toContain(
      'feat/two-run-tomb',
    );

    // Run 2: normal fs ops -> reconciles tombstone in storagePath before dropping registry row,
    // without touching non-UUID files that happen to share the prefix.
    const decoyPath = path.join(
      storagePath,
      `.pruning-${branchSlug('feat/two-run-tomb')}-not-a-uuid`,
    );
    await fs.writeFile(decoyPath, 'keep-me', 'utf8');
    rmSpy.mockRestore();
    renameSpy.mockRestore();
    process.exitCode = undefined;

    const run2 = await pruneBranchesCommand({ repo, json: true });
    expect(run2.pruned).toEqual(['feat/two-run-tomb']);
    expect(run2.failed).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    if (capturedTomb) {
      await expect(fs.access(capturedTomb)).rejects.toThrow();
    }
    await expect(fs.access(decoyPath)).resolves.toBeUndefined();
    expect(
      (await fs.readdir(storagePath)).some(
        (n) => n.startsWith('.pruning-') && !n.endsWith('not-a-uuid'),
      ),
    ).toBe(false);
    expect((await listRegisteredRepos())[0]?.branches ?? []).toEqual([]);
  });

  it('scrubs GIT_DIR on the getCurrentCheckout fallback path for unborn repositories', async () => {
    const committedHandle = await createTempDir('gitnexus-test-reg-prune-committed-');
    const unbornHandle = await createTempDir('gitnexus-test-reg-prune-unborn-');
    try {
      initGitRepo(committedHandle.dbPath);
      await fs.writeFile(path.join(committedHandle.dbPath, 'c.ts'), 'export const c = 1;\n');
      commitAll(committedHandle.dbPath, 'committed');
      initGitRepo(unbornHandle.dbPath);
      process.env.GIT_DIR = path.join(committedHandle.dbPath, '.git');

      const checkout = gitModule.getCurrentCheckout(unbornHandle.dbPath, { scrubLocalEnv: true });
      expect(checkout).toEqual({ commit: '', branch: null });
    } finally {
      await committedHandle.cleanup();
      await unbornHandle.cleanup();
    }
  });

  it('preserves the registry summary and reports failure when removing a renamed tombstone fails', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/tomb-rm-fail'],
      live: [],
    });
    const origRm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, opts) => {
      if (path.basename(String(target)).startsWith('.pruning-')) {
        throw new Error('simulated EBUSY on tombstone');
      }
      return origRm(target, opts);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.branch).toBe('feat/tomb-rm-fail');
    expect(process.exitCode).toBe(1);
    // Restored into branches/ and retained in registry.json so a retry can recover it.
    await expect(fs.access(dirs['feat/tomb-rm-fail'])).resolves.toBeUndefined();
    const entries = await listRegisteredRepos();
    expect(entries[0]?.branches?.map((b) => b.branch)).toContain('feat/tomb-rm-fail');
  });

  it('retains the registry summary when tombstone rm fails and restore succeeds (single-failure)', async () => {
    const { repo, dirs } = await seedBranches({
      deleted: ['feat/restore-ok-fail'],
      live: [],
    });
    const origRm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, opts) => {
      if (path.basename(String(target)).startsWith('.pruning-')) {
        throw new Error('simulated EPERM on tombstone rm');
      }
      return origRm(target, opts);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await pruneBranchesCommand({ repo, json: true });

    expect(result.pruned).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.branch).toBe('feat/restore-ok-fail');
    expect(process.exitCode).toBe(1);
    await expect(fs.access(dirs['feat/restore-ok-fail'])).resolves.toBeUndefined();
    const entries = await listRegisteredRepos();
    expect(entries[0]?.branches?.map((b) => b.branch)).toContain('feat/restore-ok-fail');
  });
});
