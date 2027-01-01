/**
 * Regression for PR #3060: ordinary `clean --force` must not trust a
 * registry entry that redirects repository A to repository B's external index.
 *
 * This deliberately drives the real clean command, resolver, registry reader,
 * and filesystem. Guard-only tests cannot catch a future bypass in clean.ts.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanCommand } from '../../src/cli/clean.js';
import { t } from '../../src/cli/i18n/index.js';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';
import { initGitRepo } from '../helpers/temp-git-repo.js';

describe('cleanCommand external storage ownership', () => {
  let fixture: TestDBHandle;
  let previousGitNexusHome: string | undefined;
  let repoA: string;
  let repoB: string;
  let storageB: string;
  let registryPath: string;

  beforeEach(async () => {
    fixture = await createTempDir();
    previousGitNexusHome = process.env.GITNEXUS_HOME;

    const home = path.join(fixture.dbPath, 'home');
    repoA = path.join(fixture.dbPath, 'repo-a');
    repoB = path.join(fixture.dbPath, 'repo-b');
    storageB = path.join(fixture.dbPath, 'external-index-b');
    registryPath = path.join(home, 'registry.json');

    await Promise.all([fs.mkdir(home, { recursive: true }), fs.mkdir(repoA), fs.mkdir(repoB)]);
    initGitRepo(repoA);
    initGitRepo(repoB);

    await fs.mkdir(storageB);
    const metadata = {
      repoPath: repoB,
      storagePath: storageB,
      lastCommit: 'b-indexed-commit',
      indexedAt: '2026-09-05T00:00:00.000Z',
    };
    await Promise.all([
      fs.writeFile(path.join(storageB, 'gitnexus.json'), JSON.stringify(metadata)),
      fs.writeFile(path.join(storageB, 'meta.json'), JSON.stringify(metadata)),
      fs.writeFile(path.join(storageB, 'ownership-sentinel'), 'must survive\n'),
    ]);

    // Deliberately corrupted registry: repository A names B's valid index.
    await fs.writeFile(
      registryPath,
      JSON.stringify([
        {
          name: 'repo-a',
          path: repoA,
          storagePath: storageB,
          lastCommit: 'a-indexed-commit',
          indexedAt: '2026-09-05T00:00:00.000Z',
        },
      ]),
    );

    process.env.GITNEXUS_HOME = home;
    vi.spyOn(process, 'cwd').mockReturnValue(repoA);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousGitNexusHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = previousGitNexusHome;
    await fixture.cleanup();
  });

  it('deletes a foreign repository-local .gitnexus on clean --all --force', async () => {
    const localStorage = path.join(repoA, '.gitnexus');
    await fs.mkdir(localStorage, { recursive: true });
    const metadata = {
      repoPath: repoB,
      storagePath: localStorage,
      lastCommit: 'foreign-local-commit',
      indexedAt: '2026-09-05T00:00:00.000Z',
    };
    await fs.writeFile(path.join(localStorage, 'gitnexus.json'), JSON.stringify(metadata));
    await fs.writeFile(path.join(localStorage, 'ownership-sentinel'), 'local-foreign\n');
    await fs.writeFile(
      registryPath,
      JSON.stringify([
        {
          name: 'repo-a',
          path: repoA,
          storagePath: localStorage,
          lastCommit: 'a-indexed-commit',
          indexedAt: '2026-09-05T00:00:00.000Z',
        },
      ]),
    );

    await cleanCommand({ force: true, all: true });

    await expect(fs.access(localStorage)).rejects.toBeTruthy();
    expect(JSON.parse(await fs.readFile(registryPath, 'utf-8'))).toEqual([]);
  });

  it('preserves a foreign external index and registry entry on ordinary clean --force', async () => {
    await cleanCommand({ force: true });

    await expect(fs.access(storageB)).resolves.toBeUndefined();
    await expect(fs.access(path.join(storageB, 'gitnexus.json'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(storageB, 'meta.json'))).resolves.toBeUndefined();
    await expect(fs.readFile(path.join(storageB, 'ownership-sentinel'), 'utf-8')).resolves.toBe(
      'must survive\n',
    );

    const [remainingEntry] = JSON.parse(await fs.readFile(registryPath, 'utf-8'));
    expect(remainingEntry).toMatchObject({ path: repoA, storagePath: storageB });
  });
});

describe('cleanCommand named branch empty-dir cleanup (#3331)', () => {
  let fixture: TestDBHandle;
  let previousGitNexusHome: string | undefined;
  let repo: string;
  let storagePath: string;

  beforeEach(async () => {
    fixture = await createTempDir();
    previousGitNexusHome = process.env.GITNEXUS_HOME;
    const home = path.join(fixture.dbPath, 'home');
    repo = path.join(fixture.dbPath, 'repo');
    storagePath = path.join(repo, '.gitnexus');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    initGitRepo(repo);
    process.env.GITNEXUS_HOME = home;

    const { registerRepo, getStoragePaths, saveMeta } =
      await import('../../src/storage/repo-manager.js');
    const meta = {
      repoPath: repo,
      lastCommit: 'aaa',
      indexedAt: '2026-09-20T00:00:00.000Z',
      branch: 'main',
      stats: { files: 1, nodes: 1 },
    };
    await saveMeta(storagePath, meta);
    await registerRepo(repo, meta);
    await registerRepo(
      repo,
      { ...meta, branch: 'feature/x', lastCommit: 'bbb' },
      {
        branch: 'feature/x',
      },
    );
    const branchDir = path.dirname(getStoragePaths(repo, 'feature/x', storagePath).metaPath);
    await saveMeta(branchDir, { ...meta, branch: 'feature/x' });
    expect(path.basename(path.dirname(branchDir))).toBe('branches');

    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousGitNexusHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = previousGitNexusHome;
    await fixture.cleanup();
  });

  it('named --branch --force rmdirs empty branches/ and keeps the workspace slot', async () => {
    await cleanCommand({ branch: 'feature/x', force: true });
    await expect(fs.access(path.join(storagePath, 'branches'))).rejects.toBeTruthy();
    await expect(fs.access(path.join(storagePath, 'gitnexus.json'))).resolves.toBeUndefined();
  });

  it.each([
    { force: true, all: false },
    { force: false, all: false },
    { force: true, all: true },
  ])(
    'an empty --branch names no branch and deletes nothing (force: $force, all: $all)',
    async ({ force, all }) => {
      // `--branch "$BRANCH"` with an unset variable. Read as "no --branch", it
      // fell through to the arms after it, which take whole indexes: every
      // registered one with --all, this repository's otherwise (deleted with
      // --force, previewed without).
      const { readRegistry } = await import('../../src/storage/repo-manager.js');
      const before = await readRegistry();
      expect(before).toHaveLength(1);

      await cleanCommand({ branch: '', force, all });

      await expect(fs.access(path.join(storagePath, 'gitnexus.json'))).resolves.toBeUndefined();
      await expect(fs.access(path.join(storagePath, 'branches'))).resolves.toBeUndefined();
      expect(await readRegistry()).toEqual(before);
      // Answered like any other name that no index is recorded under.
      expect(vi.mocked(console.log).mock.calls).toEqual([
        [t('clean.branchNotIndexed', { branch: '' })],
      ]);
    },
  );

  it.each(['branch', 'stale'])(
    'cleans a damaged generation pointer through %s without following it',
    async (mode) => {
      const { getStoragePaths, saveMeta } = await import('../../src/storage/repo-manager.js');
      const branchDir = path.dirname(getStoragePaths(repo, 'feature/x', storagePath).metaPath);
      const outside = path.join(fixture.dbPath, 'external-sentinel');
      await fs.writeFile(outside, 'keep external data');
      const graphPath = 'lbug.generation.' + 'a'.repeat(32);
      await fs.symlink(outside, path.join(branchDir, graphPath));
      await saveMeta(branchDir, {
        repoPath: repo,
        lastCommit: 'aaa',
        indexedAt: '2026-09-20T00:00:00.000Z',
        branch: 'feature/x',
        graphPath,
      });
      await cleanCommand(
        mode === 'branch' ? { branch: 'feature/x', force: true } : { stale: true, force: true },
      );
      await expect(fs.access(branchDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(outside, 'utf8')).toBe('keep external data');
    },
  );
});

describe('cleanCommand after a failed delete', () => {
  let fixture: TestDBHandle;
  let repo: string;
  let storagePath: string;
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    fixture = await createTempDir();
    const home = path.join(fixture.dbPath, 'home');
    repo = path.join(fixture.dbPath, 'repo');
    storagePath = path.join(repo, '.gitnexus');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    initGitRepo(repo);
    vi.stubEnv('GITNEXUS_HOME', home);

    const { registerRepo, saveMeta } = await import('../../src/storage/repo-manager.js');
    const meta = { repoPath: repo, lastCommit: 'aaa', indexedAt: '2026-09-20T00:00:00.000Z' };
    await saveMeta(storagePath, meta);
    await fs.writeFile(path.join(storagePath, 'lbug'), 'graph');
    await fs.mkdir(path.join(storagePath, 'parse-cache'));
    await fs.writeFile(path.join(storagePath, 'parse-cache', 'chunk'), 'cache');
    await registerRepo(repo, meta);
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    await fixture.cleanup();
  });

  /** Like a file that another program holds open: a delete removes what it can, then fails. */
  function lock(name: string): () => void {
    const rm = fs.rm;
    const locked = path.join(storagePath, name);
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      const dir = path.resolve(String(target));
      if (dir !== locked && !locked.startsWith(dir + path.sep)) return rm(target, options);
      if (dir === storagePath) {
        for (const other of await fs.readdir(dir)) {
          if (other !== name) await rm(path.join(dir, other), options);
        }
      }
      throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${locked}'`), {
        code: 'EBUSY',
      });
    });
    return () => spy.mockRestore();
  }

  it.each([
    { all: false, name: 'lbug' },
    { all: false, name: 'parse-cache' },
    { all: true, name: 'lbug' },
    { all: true, name: 'parse-cache' },
  ])('reports the failure and can retry (all: $all, locked: $name)', async ({ all, name }) => {
    const unlock = lock(name);
    await cleanCommand({ force: true, all });
    expect(process.exitCode).toBe(1);
    await expect(fs.access(path.join(storagePath, name))).resolves.toBeUndefined();
    expect(log.mock.calls.flat().join('\n')).not.toContain('Deleted');

    unlock();
    process.exitCode = undefined;
    await cleanCommand({ force: true, all });
    expect(process.exitCode).toBeUndefined();
    await expect(fs.access(storagePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const { readRegistry } = await import('../../src/storage/repo-manager.js');
    expect(await readRegistry()).toEqual([]);
  });
});
