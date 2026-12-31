import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncHistory, searchHistory } from '../../src/core/history/commit-store.js';
import { getStoragePaths, saveMeta } from '../../src/storage/repo-manager.js';
import { indexCommitMessages, runHistoryJob } from '../../src/core/history/commit-history.js';
import { searchCommits } from '../../src/mcp/local/search-commits.js';
import { initGitRepo } from '../helpers/temp-git-repo.js';

describe('commit history', () => {
  let cwd: string;
  let file: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const add = (title: string, body = '') => {
    // Keep long messages off the command line on Windows.
    execFileSync('git', ['commit', '--allow-empty', '-q', '-F', '-'], {
      cwd,
      input: `${title}\n\n${body}`,
    });
    return git('rev-parse', 'HEAD');
  };
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-history-'));
    file = path.join(cwd, 'history.sqlite');
    initGitRepo(cwd);
    git('config', 'commit.gpgsign', 'false');
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('indexes titles and multi-line bodies, quotes FTS syntax and supports hash prefixes', async () => {
    const a = add('修复Redis缓存失效', 'JWTToken\n\n' + 'x '.repeat(40000) + 'UserService');
    const b = add('UserService cache');
    expect(await syncHistory(file, cwd, b)).toEqual({ added: 2, removed: 0 });
    const find = (q: string) => searchHistory(file, q, 10).hits.map((row) => row.hash);
    expect(find('缓存 redis')).toEqual([a]);
    expect(find('jwt token')).toEqual([a]);
    expect(find('user service')).toEqual([b, a]);
    expect(find('UserService')).toEqual([b, a]);
    expect(find('cache OR missing')).toEqual([]);
    expect(find('cache"')).toEqual([b]);
    expect(searchHistory(file, a.slice(0, 9), 10).hits).toMatchObject([{ hash: a, score: 1 }]);
    expect(searchHistory(file, 'service', 1).hits[0].score).toBeGreaterThan(0);
  });
  it('keeps subjects and bodies aligned across consecutive commits with empty bodies', async () => {
    const first = add('first', 'older marker');
    const second = add('second');
    const third = add('third');
    const last = add('last', 'newer marker');
    expect(await syncHistory(file, cwd, last)).toEqual({ added: 4, removed: 0 });
    for (const [query, hash, subject] of [
      ['older', first, 'first'],
      ['second', second, 'second'],
      ['third', third, 'third'],
      ['newer', last, 'last'],
    ]) {
      expect(searchHistory(file, query, 10).hits).toMatchObject([{ hash, subject }]);
    }
  });
  it('keeps common ancestors and drops only unreachable commits across branch switches', async () => {
    const a = add('common');
    const main = git('branch', '--show-current');
    await syncHistory(file, cwd, a);
    expect(await syncHistory(file, cwd, a)).toEqual({ added: 0, removed: 0 });
    const b = add('obsolete');
    expect(await syncHistory(file, cwd, b)).toEqual({ added: 1, removed: 0 });
    git('checkout', '-qb', 'other', a);
    const c = add('replacement');
    expect(await syncHistory(file, cwd, c)).toEqual({ added: 1, removed: 1 });
    expect(searchHistory(file, 'obsolete', 1).hits).toEqual([]);
    expect(searchHistory(file, 'common', 1).hits[0].hash).toBe(a);
    git('checkout', '-q', main);
    expect(await syncHistory(file, cwd, b)).toEqual({ added: 1, removed: 1 });
    expect(searchHistory(file, 'replacement', 1).hits).toEqual([]);
  });
  it('includes the merged side of a merge commit and can rewind the tip', async () => {
    const a = add('base');
    const main = git('branch', '--show-current');
    git('checkout', '-qb', 'side');
    const b = add('sidechange');
    git('checkout', '-q', main);
    const c = add('mainline');
    await syncHistory(file, cwd, c);
    git('merge', '--no-ff', '-qm', 'integrate', b);
    expect(await syncHistory(file, cwd, git('rev-parse', 'HEAD'))).toEqual({
      added: 2,
      removed: 0,
    });
    expect(searchHistory(file, 'sidechange', 1).hits[0].hash).toBe(b);
    git('checkout', '-q', '--detach', a);
    expect(await syncHistory(file, cwd, a)).toEqual({ added: 0, removed: 3 });
  });
  it('publishes an update while a reader keeps its previous snapshot', async () => {
    const first = add('first');
    await syncHistory(file, cwd, first);
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      reader.exec('BEGIN');
      const snapshot = reader.prepare('SELECT tip FROM state');
      expect(snapshot.get()).toMatchObject({ tip: first });
      const next = add('second');
      await syncHistory(file, cwd, next);
      expect(snapshot.get()).toMatchObject({ tip: first });
      expect(searchHistory(file, 'second', 1)).toMatchObject({ tip: next, hits: [{ hash: next }] });
    } finally {
      reader.close();
    }
  });

  it('rolls back an interrupted Git stream and allows a retry', async () => {
    const first = add('stable');
    await syncHistory(file, cwd, first);
    const next = add('pending');
    const controller = new AbortController();
    const update = syncHistory(file, cwd, next, controller.signal);
    controller.abort(new Error('Analysis cancelled'));
    await expect(update).rejects.toThrow('Analysis cancelled');
    expect(searchHistory(file, 'pending', 1)).toMatchObject({ tip: first, hits: [] });
    expect(await syncHistory(file, cwd, next)).toEqual({ added: 1, removed: 0 });
  });

  it('rolls back changes when the checkout moved before publication', async () => {
    const a = add('stable');
    await syncHistory(file, cwd, a);
    const b = add('temporary');
    const c = add('final');
    await expect(syncHistory(file, cwd, b)).rejects.toThrow(/Checkout changed/);
    expect(searchHistory(file, 'temporary', 5)).toEqual({ tip: a, hits: [], shallow: false });
    expect(await syncHistory(file, cwd, c)).toEqual({ added: 2, removed: 0 });
  });
  it('sees newly fetched parents even if a shallow checkout keeps the same HEAD', async () => {
    const a = add('parent');
    const b = add('child');
    const clone = path.join(cwd, 'clone');
    git('clone', '-q', '--depth', '1', pathToFileURL(cwd).href, clone);
    await syncHistory(file, clone, b);
    expect(searchHistory(file, 'parent', 5)).toEqual({ tip: b, hits: [], shallow: true });
    git('-C', clone, 'fetch', '--unshallow', '-q');
    await syncHistory(file, clone, b);
    expect(searchHistory(file, 'parent', 5).hits[0].hash).toBe(a);
  });
  it('keeps branch histories in the pinned slot and refuses stale messages', async () => {
    const storagePath = path.join(cwd, '.gitnexus');
    const branch = 'release';
    const tip = add('feature');
    const base = { repoPath: cwd, lastCommit: tip, indexedAt: new Date().toISOString() };
    await saveMeta(storagePath, { ...base, branch: 'main' });
    const pin = path.dirname(getStoragePaths(cwd, branch, storagePath).metaPath);
    await saveMeta(pin, { ...base, branch });
    const log = vi.fn();
    await indexCommitMessages(storagePath, cwd, branch, log);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('1 added'));
    const selectToolRepository = vi.fn().mockResolvedValue({ ...base, name: 'one', storagePath });
    const search = (args: Record<string, unknown>) =>
      searchCommits({ selectToolRepository }, { search_query: 'feature', ...args });
    expect(await search({})).toHaveProperty('error');
    expect(await search({ branch, repo: ['one', cwd] })).toMatchObject({
      partial: false,
      results: [{ hash: tip, repo: 'one', rank: 1 }],
    });
    await saveMeta(pin, { ...base, branch, lastCommit: add('later') });
    expect(await search({ branch })).toMatchObject({
      partial: true,
      results: [],
      per_repo: [{ error: expect.stringMatching(/out of date/) }],
    });
  });
  it('skips a non-Git folder without creating a history database', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-no-git-'));
    try {
      const dir = path.join(folder, '.gitnexus');
      const log = vi.fn();
      await indexCommitMessages(dir, folder, undefined, log);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Skipping'));
      expect(fs.existsSync(path.join(dir, 'commit-history.sqlite'))).toBe(false);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('isolates history failures but propagates cancellation', async () => {
    const dir = path.join(cwd, '.gitnexus');
    const log = vi.fn();
    await saveMeta(dir, {
      repoPath: cwd,
      lastCommit: add('first'),
      indexedAt: new Date().toISOString(),
    });
    const signal = AbortSignal.abort(new Error('Analysis cancelled'));
    await expect(indexCommitMessages(dir, cwd, undefined, log, signal)).rejects.toThrow(
      'Analysis cancelled',
    );
    expect(log).not.toHaveBeenCalled();
    fs.mkdirSync(path.join(dir, 'commit-history.sqlite'));
    await indexCommitMessages(dir, cwd, undefined, log);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unavailable'));
  });
  it('never creates an index on read', async () => {
    await expect(
      runHistoryJob({ kind: 'search', file, text: 'missing', limit: 1 }),
    ).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });
  it('validates the entire request before selecting repositories', async () => {
    const selectToolRepository = vi.fn();
    for (const invalid of [
      { limit: 0 },
      { limit: 51 },
      { limit: 1.5 },
      { repo: [] },
      { repo: ['alpha', '@group'] },
      { search_query: ' ' },
      { search_query: '*' },
      { search_query: 'a'.repeat(513) },
      { branch: 5 },
    ]) {
      expect(
        await searchCommits({ selectToolRepository }, { search_query: 'test', ...invalid }),
      ).toHaveProperty('error');
    }
    expect(selectToolRepository).not.toHaveBeenCalled();
  });
});
