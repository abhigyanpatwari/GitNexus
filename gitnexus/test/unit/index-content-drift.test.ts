/**
 * Unit Tests: per-file index freshness (core/index-content-drift.ts)
 *
 * Issue #3077: `status` answered "is the index fresh?" with a repo-wide
 * `git status --porcelain` boolean, so a modified or untracked file the index
 * never reads pinned the verdict to "stale" — and because `analyze` cannot
 * commit or delete that file, the advice it printed could never clear it.
 *
 * These tests use real temporary directories rather than mocks: the whole
 * point of the helper is that it reuses analyze's own scan, so the ignore
 * rules and the large-file cap are exactly what the assertions are about.
 */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { execFileSync } from 'child_process';

import { detectIndexContentDrift } from '../../src/core/index-content-drift.js';
import { walkRepositoryPaths } from '../../src/core/ingestion/filesystem-walker.js';
import { computeFileHashes } from '../../src/storage/file-hash.js';
import { listWorkingTreeDirtyPaths } from '../../src/storage/git.js';
import {
  GITNEXUS_MANAGED_PATH_EXCLUDES,
  isGitNexusManagedPath,
} from '../../src/storage/gitnexus-managed-paths.js';

const gitExecutable = (() => {
  if (process.platform !== 'win32') return 'git';
  try {
    return (
      execFileSync('where.exe', ['git'], { encoding: 'utf8' }).split(/\r?\n/).find(Boolean) ?? 'git'
    );
  } catch {
    return 'git';
  }
})();

const isolatedTmpRoot = (() => {
  const root =
    process.platform === 'win32'
      ? path.join(path.parse(os.tmpdir()).root, 'gitnexus-drift')
      : path.join(os.tmpdir(), 'gitnexus-drift');
  fs.mkdirSync(root, { recursive: true });
  return root;
})();

const createdRepos: string[] = [];

const makeRepo = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(isolatedTmpRoot, 'repo-'));
  createdRepos.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
};

/** Reproduce what `analyze` records in `meta.fileHashes` for a repository. */
const recordCoverage = async (
  repoPath: string,
  walkOptions?: Parameters<typeof walkRepositoryPaths>[2],
): Promise<Record<string, string>> => {
  const scanned = await walkRepositoryPaths(repoPath, undefined, walkOptions);
  const hashes = await computeFileHashes(
    repoPath,
    scanned.map((f) => f.path),
  );
  return Object.fromEntries(hashes);
};

afterEach(() => {
  while (createdRepos.length > 0) {
    fs.rmSync(createdRepos.pop()!, { recursive: true, force: true });
  }
});

describe('detectIndexContentDrift', () => {
  it('reports current when every covered file still matches disk', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const recorded = await recordCoverage(repo);

    const drift = await detectIndexContentDrift(repo, recorded);

    expect(drift).toEqual({ kind: 'current', coveredFileCount: Object.keys(recorded).length });
  });

  it('stays current when a file the index does not cover is modified (#3077)', async () => {
    // `.lock` is an ignored extension, so the indexer never reads this file.
    // Under the old repo-wide dirty check its edit forced an unclearable
    // "stale" verdict on an index that was byte-current with its own coverage.
    const repo = makeRepo({
      'a.js': 'export const a = 1;\n',
      'toolingdir/state.lock': 'before\n',
    });
    const recorded = await recordCoverage(repo);
    expect(Object.keys(recorded)).not.toContain('toolingdir/state.lock');

    fs.writeFileSync(path.join(repo, 'toolingdir/state.lock'), 'after\n');

    expect(await detectIndexContentDrift(repo, recorded)).toMatchObject({ kind: 'current' });
  });

  it('stays current when an ignored directory changes', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const recorded = await recordCoverage(repo);

    fs.mkdirSync(path.join(repo, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'node_modules', 'left-pad', 'index.js'),
      'module.exports=1;\n',
    );

    expect(await detectIndexContentDrift(repo, recorded)).toMatchObject({ kind: 'current' });
  });

  it('reports the covered file that changed', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n', 'b.js': 'export const b = 2;\n' });
    const recorded = await recordCoverage(repo);

    fs.writeFileSync(path.join(repo, 'b.js'), 'export const b = 3;\n');

    const drift = await detectIndexContentDrift(repo, recorded);
    expect(drift).toMatchObject({ kind: 'drifted', changed: ['b.js'], added: [], deleted: [] });
  });

  it('reports a new coverable file as added rather than certifying the index', async () => {
    // The index is missing a file `analyze` would pick up, so "up-to-date"
    // would be a false all-clear even though every recorded hash matches.
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const recorded = await recordCoverage(repo);

    fs.writeFileSync(path.join(repo, 'new-source.js'), 'export const n = 1;\n');

    expect(await detectIndexContentDrift(repo, recorded)).toMatchObject({
      kind: 'drifted',
      added: ['new-source.js'],
      changed: [],
    });
  });

  it('reports a newly ignored file as removed from coverage without deleting it', async () => {
    const coverage = { maxFileSizeBytes: 512 * 1024 };
    const repo = makeRepo({
      'src/keep.js': 'export const keep = 1;\n',
      'src/omit.js': 'export const omit = 1;\n',
    });
    const recorded = await recordCoverage(repo, coverage);
    expect(recorded).toHaveProperty(['src/omit.js']);

    fs.writeFileSync(path.join(repo, '.gitnexusignore'), 'src/omit.js\n');

    const rescanned = await recordCoverage(repo, coverage);
    expect(rescanned).not.toHaveProperty(['src/omit.js']);
    expect(fs.existsSync(path.join(repo, 'src/omit.js'))).toBe(true);
    expect(await detectIndexContentDrift(repo, recorded, coverage)).toEqual({
      kind: 'drifted',
      changed: [],
      added: [],
      deleted: ['src/omit.js'],
    });
    expect(await detectIndexContentDrift(repo, rescanned, coverage)).toEqual({
      kind: 'current',
      coveredFileCount: 1,
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an incomplete directory scan as unmeasurable instead of deleting coverage',
    async () => {
      const coverage = { maxFileSizeBytes: 512 * 1024 };
      const repo = makeRepo({
        'visible.js': 'export const visible = 1;\n',
        'hidden/covered.js': 'export const covered = 1;\n',
      });
      const recorded = await recordCoverage(repo, coverage);
      expect(recorded).toHaveProperty(['hidden/covered.js']);

      const directory = path.join(repo, 'hidden');
      fs.chmodSync(directory, 0o100);
      try {
        // The path is known and the file is readable, but glob cannot list its directory.
        expect(() => fs.readdirSync(directory)).toThrow();
        expect(fs.readFileSync(path.join(directory, 'covered.js'), 'utf8')).toContain('covered');
        expect(await detectIndexContentDrift(repo, recorded, coverage)).toEqual({
          kind: 'unmeasurable',
          reason: 'scan-failed',
        });
      } finally {
        fs.chmodSync(directory, 0o700);
      }
      expect(await detectIndexContentDrift(repo, recorded, coverage)).toEqual({
        kind: 'current',
        coveredFileCount: 2,
      });
    },
  );

  it('reports a removed covered file as deleted', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n', 'b.js': 'export const b = 2;\n' });
    const recorded = await recordCoverage(repo);

    fs.rmSync(path.join(repo, 'b.js'));

    expect(await detectIndexContentDrift(repo, recorded)).toMatchObject({
      kind: 'drifted',
      deleted: ['b.js'],
      changed: [],
    });
  });

  it('clears back to current once the coverage set is re-recorded', async () => {
    // The loop the issue reports: `analyze` ran, reported success, and the
    // verdict did not move. Re-recording coverage must settle the verdict.
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const stale = await recordCoverage(repo);
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'scratch\n');
    expect(await detectIndexContentDrift(repo, stale)).toMatchObject({ kind: 'drifted' });

    const reanalyzed = await recordCoverage(repo);

    expect(await detectIndexContentDrift(repo, reanalyzed)).toMatchObject({ kind: 'current' });
  });

  it("ignores GitNexus's own analyze output on both sides", async () => {
    // analyze rewrites AGENTS.md/CLAUDE.md after recording hashes. Counting
    // them made a freshly indexed repo report itself stale: absent from the
    // first run's coverage, then rewritten on every run after that.
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const firstRun = await recordCoverage(repo);
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'stats block\n');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'stats block\n');

    expect(await detectIndexContentDrift(repo, firstRun)).toMatchObject({ kind: 'current' });

    const secondRun = await recordCoverage(repo);
    expect(Object.keys(secondRun)).toContain('AGENTS.md');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'refreshed stats block\n');

    expect(await detectIndexContentDrift(repo, secondRun)).toMatchObject({ kind: 'current' });
  });

  it('is unmeasurable, not current, when metadata carries no file hashes', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });

    expect(await detectIndexContentDrift(repo, undefined)).toEqual({
      kind: 'unmeasurable',
      reason: 'no-file-hashes',
    });
    expect(await detectIndexContentDrift(repo, {})).toEqual({
      kind: 'unmeasurable',
      reason: 'no-file-hashes',
    });
  });

  it('is unmeasurable when the repository scan throws', async () => {
    const drift = await detectIndexContentDrift('/no-such-gitnexus-drift-repo', {
      'a.js': 'deadbeef',
    });
    expect(drift).toEqual({ kind: 'unmeasurable', reason: 'scan-failed' });
  });

  it('replays a recorded max-file-size so a later default cap cannot drop coverage', async () => {
    // `.bin` is a hardcoded ignore; a large source file is what analyze would
    // actually hash once `--max-file-size` / GITNEXUS_MAX_FILE_SIZE is raised.
    const raisedCap = 1024 * 1024;
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    fs.writeFileSync(path.join(repo, 'payload.js'), Buffer.alloc(700 * 1024, 1));
    const recorded = await recordCoverage(repo, { maxFileSizeBytes: raisedCap, quiet: true });
    expect(Object.keys(recorded)).toContain('payload.js');

    const withPolicy = await detectIndexContentDrift(repo, recorded, {
      maxFileSizeBytes: raisedCap,
    });
    expect(withPolicy).toMatchObject({ kind: 'current' });

    // No persisted policy (indexes from before `indexCoverage`): the file is
    // still on disk and hashed, so a later default cap must not call it deleted.
    expect(await detectIndexContentDrift(repo, recorded)).toMatchObject({ kind: 'current' });
  });

  it('replays the analyze-time dot-directory list, whatever the environment says now', async () => {
    const repo = makeRepo({
      'a.js': 'export const a = 1;\n',
      'pkg/.scallywag/unit.js': 'export const unit = 1;\n',
    });
    const policy = { maxFileSizeBytes: 512 * 1024, includeDotDirs: ['.scallywag'] };
    const recorded = await recordCoverage(repo, { includeDotDirs: policy.includeDotDirs });
    expect(Object.keys(recorded)).toContain('pkg/.scallywag/unit.js');

    const original = process.env.GITNEXUS_INCLUDE_DOT_DIRS;
    delete process.env.GITNEXUS_INCLUDE_DOT_DIRS;
    try {
      expect(await detectIndexContentDrift(repo, recorded, policy)).toMatchObject({
        kind: 'current',
      });
      fs.writeFileSync(path.join(repo, 'pkg/.scallywag/unit.js'), 'export const unit = 2;\n');
      expect(await detectIndexContentDrift(repo, recorded, policy)).toMatchObject({
        kind: 'drifted',
        changed: ['pkg/.scallywag/unit.js'],
      });
    } finally {
      if (original !== undefined) process.env.GITNEXUS_INCLUDE_DOT_DIRS = original;
    }
  });

  it('does not report dot-directory files as added for an index built without the option', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const recorded = await recordCoverage(repo, { includeDotDirs: [] });
    fs.mkdirSync(path.join(repo, '.scallywag'));
    fs.writeFileSync(path.join(repo, '.scallywag/unit.js'), 'export const unit = 1;\n');

    const original = process.env.GITNEXUS_INCLUDE_DOT_DIRS;
    process.env.GITNEXUS_INCLUDE_DOT_DIRS = '.scallywag';
    try {
      expect(
        await detectIndexContentDrift(repo, recorded, { maxFileSizeBytes: 512 * 1024 }),
      ).toMatchObject({ kind: 'current' });
    } finally {
      if (original === undefined) {
        delete process.env.GITNEXUS_INCLUDE_DOT_DIRS;
      } else {
        process.env.GITNEXUS_INCLUDE_DOT_DIRS = original;
      }
    }
  });

  it('treats a covered file that can no longer be read as changed, not current', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return;
    }
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    const recorded = await recordCoverage(repo);
    const target = path.join(repo, 'a.js');
    fs.chmodSync(target, 0);
    try {
      expect(await detectIndexContentDrift(repo, recorded)).toMatchObject({
        kind: 'drifted',
        changed: ['a.js'],
      });
    } finally {
      fs.chmodSync(target, 0o644);
    }
  });

  it('re-hashes a path that was dirty at index time even after Git is clean', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    execFileSync(gitExecutable, ['init'], { cwd: repo });
    execFileSync(gitExecutable, ['add', '.'], { cwd: repo });
    execFileSync(
      gitExecutable,
      ['-c', 'user.email=t@t.test', '-c', 'user.name=t', 'commit', '-m', 'i'],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
    const recorded = await recordCoverage(repo);
    execFileSync(gitExecutable, ['checkout', '--', 'a.js'], { cwd: repo });

    const skipped = await detectIndexContentDrift(repo, recorded, {
      maxFileSizeBytes: 512 * 1024,
      dirtyPaths: [],
    });
    expect(skipped).toMatchObject({ kind: 'current' });

    const restored = await detectIndexContentDrift(repo, recorded, {
      maxFileSizeBytes: 512 * 1024,
      dirtyPaths: ['a.js'],
    });
    expect(restored).toMatchObject({ kind: 'drifted', changed: ['a.js'] });
  });

  it.each(['--assume-unchanged', '--skip-worktree'])(
    'does not let git update-index %s hide covered-file drift',
    async (flag) => {
      const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
      execFileSync(gitExecutable, ['init', '-q'], { cwd: repo });
      execFileSync(gitExecutable, ['add', '--', 'a.js'], { cwd: repo });
      execFileSync(
        gitExecutable,
        ['-c', 'user.email=t@t.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'],
        { cwd: repo },
      );
      const recorded = await recordCoverage(repo);
      execFileSync(gitExecutable, ['update-index', flag, '--', 'a.js'], { cwd: repo });
      fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
      const listed = listWorkingTreeDirtyPaths(repo);
      expect(listed).not.toBeNull();
      expect(listed).toContain('a.js');

      expect(
        await detectIndexContentDrift(repo, recorded, {
          maxFileSizeBytes: 512 * 1024,
          dirtyPaths: [],
        }),
      ).toMatchObject({ kind: 'drifted', changed: ['a.js'] });
    },
  );

  it('hashes the full intersection when the Git path query fails', async () => {
    const repo = makeRepo({ 'a.js': 'export const a = 1;\n' });
    execFileSync(gitExecutable, ['init', '-q'], { cwd: repo });
    execFileSync(gitExecutable, ['add', '--', 'a.js'], { cwd: repo });
    execFileSync(
      gitExecutable,
      ['-c', 'user.email=t@t.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'],
      { cwd: repo },
    );
    const recorded = await recordCoverage(repo);
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');

    const savedPath = process.env.PATH;
    try {
      process.env.PATH = '';
      expect(listWorkingTreeDirtyPaths(repo)).toBeNull();
      expect(
        await detectIndexContentDrift(repo, recorded, {
          maxFileSizeBytes: 512 * 1024,
          dirtyPaths: [],
        }),
      ).toMatchObject({ kind: 'drifted', changed: ['a.js'] });
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it.each(process.platform === 'win32' ? ['ä.js'] : ['ä.js', 'a -> b.js', 'line\nbreak.js'])(
    'detects drift for porcelain-sensitive filename %j',
    async (fileName) => {
      const repo = makeRepo({ [fileName]: 'export const a = 1;\n' });
      execFileSync(gitExecutable, ['init', '-q'], { cwd: repo });
      execFileSync(gitExecutable, ['add', '--', fileName], { cwd: repo });
      execFileSync(
        gitExecutable,
        ['-c', 'user.email=t@t.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'],
        { cwd: repo },
      );
      const recorded = await recordCoverage(repo);
      fs.writeFileSync(path.join(repo, fileName), 'export const a = 2;\n');

      expect(
        await detectIndexContentDrift(repo, recorded, {
          maxFileSizeBytes: 512 * 1024,
          dirtyPaths: [],
        }),
      ).toMatchObject({ kind: 'drifted', changed: [fileName] });
    },
  );
});

describe('isGitNexusManagedPath', () => {
  it('matches managed files and whole managed trees', () => {
    expect(isGitNexusManagedPath('AGENTS.md')).toBe(true);
    expect(isGitNexusManagedPath('CLAUDE.md')).toBe(true);
    expect(isGitNexusManagedPath('.agents/skills/gitnexus-area-auth/SKILL.md')).toBe(true);
    expect(isGitNexusManagedPath('.gitnexus/meta.json')).toBe(true);
  });

  it('does not match prefix collisions or nested lookalikes', () => {
    // Same boundaries the `:(exclude)` pathspecs enforce for isWorkingTreeDirty.
    expect(isGitNexusManagedPath('.agentsrc')).toBe(false);
    expect(isGitNexusManagedPath('.claudefoo')).toBe(false);
    expect(isGitNexusManagedPath('subdir/.agents/x')).toBe(false);
    expect(isGitNexusManagedPath('docs/AGENTS.md')).toBe(false);
  });

  it('emits root-anchored recursive pathspecs for every managed path', () => {
    expect(GITNEXUS_MANAGED_PATH_EXCLUDES).toContain(':(exclude,glob)./AGENTS.md');
    expect(GITNEXUS_MANAGED_PATH_EXCLUDES).toContain(':(exclude,glob)./.agents');
    expect(GITNEXUS_MANAGED_PATH_EXCLUDES).toContain(':(exclude,glob)./.agents/**');
  });
});

describe('walkRepositoryPaths quiet option', () => {
  const savedMaxFileSize = process.env.GITNEXUS_MAX_FILE_SIZE;
  const savedProgressActive = process.env.GITNEXUS_ANALYZE_PROGRESS_ACTIVE;

  afterEach(() => {
    if (savedMaxFileSize === undefined) delete process.env.GITNEXUS_MAX_FILE_SIZE;
    else process.env.GITNEXUS_MAX_FILE_SIZE = savedMaxFileSize;
    if (savedProgressActive === undefined) delete process.env.GITNEXUS_ANALYZE_PROGRESS_ACTIVE;
    else process.env.GITNEXUS_ANALYZE_PROGRESS_ACTIVE = savedProgressActive;
  });

  it('suppresses the large-file notice so read-only callers stay silent', async () => {
    const repo = makeRepo({ 'big.js': `// ${'x'.repeat(4096)}\n` });
    process.env.GITNEXUS_MAX_FILE_SIZE = '1'; // 1KB cap — big.js is skipped
    process.env.GITNEXUS_ANALYZE_PROGRESS_ACTIVE = '1'; // routes the notice to console.warn

    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      const noisy = await walkRepositoryPaths(repo);
      const noisyCount = warnings.length;
      warnings.length = 0;
      const quiet = await walkRepositoryPaths(repo, undefined, { quiet: true });

      expect(noisyCount).toBeGreaterThan(0);
      expect(warnings).toEqual([]);
      expect(quiet).toEqual(noisy);
    } finally {
      console.warn = originalWarn;
    }
  });
});
