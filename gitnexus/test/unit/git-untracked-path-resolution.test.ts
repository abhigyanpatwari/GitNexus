/**
 * `listUntrackedPaths` runs git by absolute path (Sonar S4036). It must find
 * that path by scanning PATH itself: hosts without `/usr/bin/which` (NixOS,
 * Guix) otherwise failed the probe, and `detect_changes` scope `all` then
 * reported a clean tree as partial/unknown (CLI exit 1) instead of exit 0.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';

// Hide every `which` binary: the old resolver shelled out to one of them.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const hideWhich = (p: unknown) => /[\\/]which(\.exe)?$/.test(String(p));
  return {
    ...actual,
    default: actual,
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) =>
      hideWhich(p) ? false : actual.existsSync(p),
  };
});

const tempDirs = createTempDirPool('gnx-git-resolve-');
const originalPath = process.env.PATH;

const realGit = (): string => {
  for (const dir of (originalPath ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    if (path.isAbsolute(dir) && existsSync(candidate)) return candidate;
  }
  throw new Error('git not found on PATH');
};

const seedRepo = (): string => {
  const repo = tempDirs.dir();
  initGitRepo(repo);
  writeFileSync(path.join(repo, 'app.ts'), 'export const a = 1;\n');
  commitAll(repo, 'initial');
  writeFileSync(path.join(repo, 'extra.ts'), 'export const b = 2;\n');
  return repo;
};

// POSIX only: symlinks and mode bits do not model Windows `git.exe` lookup.
describe.skipIf(process.platform === 'win32')('Git executable resolution', () => {
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  it('finds git on PATH without a `which` binary', async () => {
    const { listUntrackedPaths } = await import('../../src/storage/git.js');
    const repo = seedRepo();
    const bin = tempDirs.dir();
    symlinkSync(realGit(), path.join(bin, 'git'));
    process.env.PATH = bin;
    expect(listUntrackedPaths(repo)).toEqual(['extra.ts']);
  });

  it('uses an absolute Git executable for linked worktree checks and rejects relative PATH entries', async () => {
    const { linkedAnalysisSource } = await import('../../src/storage/git.js');
    const repo = seedRepo();
    const linked = path.join(tempDirs.dir(), 'linked');
    const git = realGit();
    execFileSync(git, ['worktree', 'add', '-q', '--detach', linked, 'HEAD'], { cwd: repo });
    const bin = tempDirs.dir();
    symlinkSync(git, path.join(bin, 'git'));
    process.env.PATH = `"${bin}"`;
    expect(linkedAnalysisSource(repo, linked)).toBe(realpathSync(linked));

    process.env.PATH = path.relative(process.cwd(), bin);
    expect(() => linkedAnalysisSource(repo, linked)).toThrow(/Git executable not found on PATH/);
  });

  it('rejects a source that is not a linked worktree of the repo', async () => {
    const { linkedAnalysisSource } = await import('../../src/storage/git.js');
    const repo = seedRepo();
    const bin = tempDirs.dir();
    symlinkSync(realGit(), path.join(bin, 'git'));
    process.env.PATH = bin;
    // same path as repo => not a linked worktree
    expect(() => linkedAnalysisSource(repo, repo)).toThrow(
      /Expected a linked source worktree of the destination repository/,
    );
  });

  it('fails closed when PATH has no git', async () => {
    const { listUntrackedPaths } = await import('../../src/storage/git.js');
    const repo = seedRepo();
    process.env.PATH = tempDirs.dir();
    expect(listUntrackedPaths(repo)).toBeNull();
  });

  it('skips non-executable git files and empty PATH entries', async () => {
    const { listUntrackedPaths } = await import('../../src/storage/git.js');
    const repo = seedRepo();
    const decoy = tempDirs.dir();
    writeFileSync(path.join(decoy, 'git'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(decoy, 'git'), 0o644);
    process.env.PATH = [decoy, ''].join(path.delimiter);
    expect(listUntrackedPaths(repo)).toBeNull();

    const bin = tempDirs.dir();
    symlinkSync(realGit(), path.join(bin, 'git'));
    // Decoy first: null alone could mean exec of the decoy failed. A later
    // valid entry must still resolve, which only happens if the decoy is skipped.
    process.env.PATH = [decoy, '', bin].join(path.delimiter);
    expect(listUntrackedPaths(repo)).toEqual(['extra.ts']);
  });
});
