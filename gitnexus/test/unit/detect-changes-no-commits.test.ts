/**
 * A repository can be indexed before its first commit. `HEAD` names no commit
 * there, so scope `all` compares the tracked files with an empty tree.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import * as pool from '../../src/core/lbug/pool-adapter.js';
import * as registry from '../../src/storage/repo-manager.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';

interface Result {
  error?: string;
  summary: {
    changed_count: number;
    changed_files?: number;
    incompatible_calls_checked?: boolean;
    risk_level: string;
    message?: string;
  };
  changed_symbols: { name: string }[];
  omitted_untracked_sources?: string[];
  unmapped_files?: string[];
  partial?: boolean;
}

const tempDirs = createTempDirPool('gnx-detect-no-commits-');

describe('detect_changes scope all in a repository with no commits', () => {
  let repoDir: string;
  let backend: LocalBackend;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf-8', stdio: 'pipe' });
  const write = (file: string, text: string) => writeFileSync(path.join(repoDir, file), text);
  const detect = async (scope = 'all') =>
    (await backend.callTool('detect_changes', { scope, repo: 'no-commits' })) as Result;

  beforeEach(async () => {
    // The broken-branch tests write the branch file, and reftable has none.
    // Older Git ignores this variable and always uses files.
    vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');
    repoDir = tempDirs.dir();
    initGitRepo(repoDir);
    const storagePath = path.join(repoDir, '.gitnexus');
    mkdirSync(path.join(storagePath, 'lbug'), { recursive: true });
    writeFileSync(path.join(storagePath, 'meta.json'), '{}');
    vi.spyOn(registry, 'listRegisteredRepos').mockResolvedValue([
      {
        name: 'no-commits',
        path: repoDir,
        storagePath,
        indexedAt: '2026-01-01T00:00:00Z',
        lastCommit: '',
      },
    ]);
    vi.spyOn(pool, 'initLbug').mockResolvedValue(false);
    vi.spyOn(pool, 'isLbugReady').mockReturnValue(true);
    vi.spyOn(pool, 'executeParameterized').mockResolvedValue([]);
    backend = new LocalBackend();
    await backend.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await backend?.dispose();
  });

  it('reports every staged file, with its unstaged edits, as changed', async () => {
    write('app.ts', 'export const a = 1;\n');
    write('notes.md', '# notes\n');
    git('add', 'app.ts', 'notes.md');
    write('app.ts', 'export const a = 1;\nexport const b = 2;\n');
    // Only the unstaged edit has a second line, so `b` is reported only if it is in the diff.
    vi.mocked(pool.executeParameterized).mockImplementation(async (_db, query) =>
      query.includes('diffPath')
        ? [
            {
              diffPath: 'app.ts',
              id: 'Const:app.ts:b',
              name: 'b',
              type: 'Const',
              filePath: 'app.ts',
              startLine: 1,
              endLine: 1,
            },
          ]
        : [],
    );

    const result = await detect();

    expect(result.error).toBeUndefined();
    expect(result.summary.changed_files).toBe(2);
    expect(result.changed_symbols).toMatchObject([{ name: 'b' }]);
  });

  it('names untracked sources when nothing is staged yet', async () => {
    write('app.ts', 'export const a = 1;\n');

    const result = await detect();

    expect(result.error).toBeUndefined();
    expect(result.summary.changed_count).toBe(0);
    expect(result.omitted_untracked_sources).toEqual(['app.ts']);
  });

  it('still recognises a staged script that has no extension', async () => {
    write('tool', '#!/usr/bin/env python3\nprint(1)\n');
    write('NOTES', 'plain text\n');
    git('add', 'tool', 'NOTES');

    const result = await detect();

    expect(result.error).toBeUndefined();
    expect(result.partial).toBe(true);
    expect(JSON.stringify(result)).toContain('tool');
    expect(JSON.stringify(result)).not.toContain('NOTES');
  });

  it.each(['all', 'staged'])(
    'checks the signatures of a staged Python file with scope %s',
    async (scope) => {
      write('app.py', 'def greet(name):\n    return name\n');
      git('add', 'app.py');
      vi.mocked(pool.executeParameterized).mockImplementation(async (_db, query) =>
        query.includes('diffPath')
          ? [
              {
                diffPath: 'app.py',
                id: 'Function:app.py:greet',
                name: 'greet',
                type: 'Function',
                filePath: 'app.py',
                startLine: 0,
                endLine: 1,
              },
            ]
          : [],
      );

      const result = await detect(scope);

      expect(result.error).toBeUndefined();
      expect(result.changed_symbols).toMatchObject([{ name: 'greet' }]);
      expect(result.summary.incompatible_calls_checked).toBe(true);
      // `partial` makes the CLI exit with 1.
      expect(result.partial).toBeUndefined();
    },
  );

  it.each(['all', 'staged'])(
    'is not confused by a tag named HEAD on an orphan branch with scope %s',
    async (scope) => {
      write('app.ts', 'export const a = 1;\n');
      commitAll(repoDir, 'initial');
      const start = git('rev-parse', 'HEAD').trim();
      git('checkout', '-q', '--orphan', 'fresh');
      git('update-ref', 'refs/tags/HEAD', start);

      const result = await detect(scope);

      expect(result.error).toBeUndefined();
      expect(result.summary.changed_files).toBeGreaterThan(0);
    },
  );

  it('works on an orphan branch, which has no commit of its own', async () => {
    write('app.ts', 'export const a = 1;\n');
    commitAll(repoDir, 'initial');
    git('checkout', '-q', '--orphan', 'fresh');

    const result = await detect();

    expect(result.error).toBeUndefined();
    expect(result.summary.changed_files).toBeGreaterThan(0);
  });

  it('works on a new branch named like the text Git shows for a broken one', async () => {
    write('app.ts', 'export const a = 1;\n');
    git('add', 'app.ts');
    git('symbolic-ref', 'HEAD', 'refs/heads/(unknown)');

    const result = await detect();

    expect(result.error).toBeUndefined();
    expect(result.summary.changed_files).toBe(1);
  });

  it.each(['before', 'after'])(
    'is not confused by a file named HEAD %s the first commit',
    async (when) => {
      write('app.ts', 'export const a = 1;\n');
      if (when === 'after') commitAll(repoDir, 'initial');
      write('app.ts', 'export const a = 2;\n');
      git('add', 'app.ts');
      write('HEAD', 'not a revision\n');

      const result = await detect();

      expect(result.error).toBeUndefined();
      expect(result.summary.changed_files).toBe(1);
    },
  );

  it.each([
    ['points at a missing commit', '1'.repeat(40)],
    ['cannot be read', 'not a commit id'],
  ])('still reports the git error when the branch %s', async (_name, ref) => {
    write('app.ts', 'export const a = 1;\n');
    commitAll(repoDir, 'initial');
    const branch = git('symbolic-ref', 'HEAD').trim();
    writeFileSync(path.join(repoDir, '.git', branch), `${ref}\n`);

    expect((await detect()).error).toMatch(/Git diff failed/);
  });

  it('still reports the git error when HEAD points at something other than a branch', async () => {
    write('app.ts', 'export const a = 1;\n');
    git('add', 'app.ts');
    git('symbolic-ref', 'HEAD', 'refs/tags/missing');

    expect((await detect()).error).toMatch(/Git diff failed/);
  });
});
