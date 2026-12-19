import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pathInsideRepo } from '../../src/mcp/local/local-backend.js';
import { pathInside, repoRelativeHint } from '../../src/mcp/local/path-predicate.js';

// Absolute on every platform (a drive path on Windows).
const root = path.resolve('/work/repo');
const inside = (absolutePath: string) => pathInside(root, absolutePath);

describe('repoRelativeHint', () => {
  it('makes an absolute path inside the repository relative to it, matched whole', () => {
    expect(repoRelativeHint(path.join(root, 'src', 'b', 'helper.ts'), inside)).toEqual({
      path: 'src/b/helper.ts',
      match: 'exact',
    });
  });

  it.each([
    ['C:/repo', String.raw`c:\repo\src\a.ts`],
    [String.raw`C:\repo`, 'C:/repo/src/a.ts'],
    [String.raw`\\host\share\repo`, String.raw`\\host\share\repo\src\a.ts`],
    ['//host/share/repo', '//host/share/repo/src/a.ts'],
  ])('anchors the Windows path under %s on any host', (checkout, hint) => {
    expect(repoRelativeHint(hint, (target) => pathInside(checkout, target))).toEqual({
      path: 'src/a.ts',
      match: 'exact',
    });
  });

  it.runIf(path.sep === '/')('never treats a foreign drive as relative to the server cwd', () => {
    const hint = String.raw`C:\repo\src\a.ts`;
    const cwd = process.cwd();
    const realpath = vi.spyOn(fs.realpathSync, 'native');
    try {
      expect(pathInside(cwd, hint)).toBeUndefined();
      expect(repoRelativeHint(hint, (target) => pathInsideRepo(cwd, target, cwd))).toEqual({
        path: 'C:/repo/src/a.ts',
        match: 'exact',
      });
      expect(realpath.mock.calls.every(([target]) => target === cwd)).toBe(true);
    } finally {
      realpath.mockRestore();
    }
  });

  it('reads a ./ path as the path or a trailing run of its segments', () => {
    const suffix = { path: 'src/b/helper.ts', match: 'suffix' };
    expect(repoRelativeHint('./src/b/helper.ts', inside)).toEqual(suffix);
    expect(repoRelativeHint('.//src//b/./helper.ts', inside)).toEqual(suffix);
    expect(repoRelativeHint(String.raw`.\src\b\helper.ts`, inside)).toEqual(suffix);
  });

  it('matches any other hint as a part of the path, with / for a backslash', () => {
    expect(repoRelativeHint('b/helper.ts', inside)).toEqual({ path: 'b/helper.ts', match: 'part' });
    expect(repoRelativeHint(String.raw`b\helper.ts`, inside)).toEqual({
      path: 'b/helper.ts',
      match: 'part',
    });
  });

  it('keeps boundary whitespace that belongs to the filename', () => {
    expect(repoRelativeHint(path.join(root, 'a.ts '), inside)).toEqual({
      path: 'a.ts ',
      match: 'exact',
    });
    expect(repoRelativeHint('./a.ts ', inside)).toEqual({ path: 'a.ts ', match: 'suffix' });
    expect(repoRelativeHint(' a.ts', inside)).toEqual({ path: ' a.ts', match: 'part' });
  });

  it('matches a path outside the repository and the root itself as a part, and keeps a blank hint', () => {
    const outside = path.join(path.resolve('/work/other'), 'helper.ts');
    expect(repoRelativeHint(outside, inside)).toEqual({
      path: outside.replaceAll('\\', '/'),
      match: 'part',
    });
    expect(repoRelativeHint(root, inside)).toEqual({
      path: root.replaceAll('\\', '/'),
      match: 'part',
    });
    expect(repoRelativeHint('  ', inside)).toEqual({ path: '  ', match: 'part' });
    expect(repoRelativeHint('./', inside)).toEqual({ path: './', match: 'part' });
  });
});

describe('pathInside', () => {
  it('rejects the root itself, its parent and a sibling that shares its name as a prefix', () => {
    expect(pathInside(root, root)).toBeUndefined();
    expect(pathInside(root, path.dirname(root))).toBeUndefined();
    expect(pathInside(root, `${root}-old${path.sep}a.ts`)).toBeUndefined();
  });

  it('keeps a directory whose name starts with two dots', () => {
    expect(pathInside(root, path.join(root, '..cache', 'a.ts'))).toBe(path.join('..cache', 'a.ts'));
  });

  it('rejects other Windows drives, shares and paths that leave the root', () => {
    expect(pathInside('C:/repo', 'D:/repo/a.ts')).toBeUndefined();
    expect(pathInside('//host/share/repo', '//host/other/repo/a.ts')).toBeUndefined();
    expect(pathInside('C:/repo', String.raw`C:\repo\..\other\a.ts`)).toBeUndefined();
  });
});

describe('pathInsideRepo', () => {
  let temp = '';
  let real = '';
  let link = '';
  beforeAll(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gnx-file-hint-'));
    real = path.join(temp, 'real');
    link = path.join(temp, 'link');
    fs.mkdirSync(path.join(real, 'src'), { recursive: true });
    fs.writeFileSync(path.join(real, 'src', 'a.ts'), '');
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    fs.symlinkSync(real, link, 'junction');
  });
  afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

  it('answers from the deepest root, so a worktree inside the checkout reads as the repository', () => {
    const worktree = path.join(root, '.claude', 'worktrees', 'feat');
    expect(pathInsideRepo(root, path.join(worktree, 'src', 'a.ts'), worktree)).toBe(
      path.join('src', 'a.ts'),
    );
    expect(pathInsideRepo(root, path.join(root, 'src', 'a.ts'), worktree)).toBe(
      path.join('src', 'a.ts'),
    );
  });

  it('reads a path through a link to the repository, and the real path of one registered through a link', () => {
    const expected = path.join('src', 'a.ts');
    expect(pathInsideRepo(real, path.join(link, 'src', 'a.ts'), real)).toBe(expected);
    expect(pathInsideRepo(link, path.join(real, 'src', 'a.ts'), link)).toBe(expected);
  });

  it('prefers the nested worktree under both spellings of a symlinked parent', () => {
    const repo = path.join(link, 'src');
    const physical = fs.realpathSync.native(repo);
    const worktree = path.join(physical, 'worktrees', 'feature');
    const alias = path.join(repo, 'worktrees', 'feature');
    const file = path.join('lib', 'helper.ts');
    expect(pathInsideRepo(repo, path.join(worktree, file), worktree)).toBe(file);
    expect(pathInsideRepo(repo, path.join(alias, file), worktree)).toBe(file);
    expect(pathInsideRepo(repo, path.join(worktree, file), alias)).toBe(file);
  });

  it('places nothing outside the repository', () => {
    expect(pathInsideRepo(real, path.join(temp, 'elsewhere.ts'), real)).toBeUndefined();
  });

  it('never resolves a network path: that would open a connection to the host', () => {
    const realpath = vi.spyOn(fs.realpathSync, 'native');
    try {
      const hints = ['//host/share/a.ts', String.raw`\\host\share\a.ts`];
      for (const hint of hints) expect(pathInsideRepo(real, hint, real)).toBeUndefined();
      const resolved = realpath.mock.calls.map(([target]) => String(target));
      expect(resolved.filter((target) => hints.includes(target))).toEqual([]);
    } finally {
      realpath.mockRestore();
    }
  });
});
