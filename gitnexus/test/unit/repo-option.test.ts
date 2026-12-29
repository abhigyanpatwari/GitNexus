import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRepoOption } from '../../src/cli/repo-option.js';

const indexed = vi.hoisted(() => ({ hasIndex: vi.fn<(folder: string) => Promise<boolean>>() }));
vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/repo-manager.js')>()),
  hasIndex: indexed.hasIndex,
}));

describe('resolveRepoOption', () => {
  let base: string;
  let root: string;
  let sub: string;

  beforeEach(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-repo-option-')));
    root = path.join(base, 'shop');
    sub = path.join(root, 'packages', 'api');
    fs.mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', root]);
    indexed.hasIndex.mockReset().mockResolvedValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const standIn = (folder: string) => vi.spyOn(process, 'cwd').mockReturnValue(folder);
  const index = (...folders: string[]) =>
    indexed.hasIndex.mockImplementation(async (folder) => folders.includes(folder));

  it.each([undefined, '', 'shop', '.dotfiles', '..', './shop', '@group'])(
    'passes %j on as written',
    async (repo) => {
      standIn(sub);
      expect(await resolveRepoOption(repo)).toBe(repo);
      expect(indexed.hasIndex).not.toHaveBeenCalled();
    },
  );

  it.each(['.', './', '.\\'])(
    'finds the indexed repository above a subfolder for %j',
    async (dot) => {
      standIn(sub);
      index(root);
      expect(await resolveRepoOption(dot)).toBe(root);
    },
  );

  it('prefers a folder that has its own index over the Git root', async () => {
    standIn(sub);
    index(root, path.dirname(sub));
    expect(await resolveRepoOption('.')).toBe(path.dirname(sub));
  });

  it('does not leave an unindexed repository for an indexed folder above it', async () => {
    standIn(sub);
    index(base);
    expect(await resolveRepoOption('.')).toBe(root);
  });

  it('does not leave an unindexed repository reached through a link', async () => {
    const link = path.join(base, 'link');
    fs.symlinkSync(root, link, 'junction');
    standIn(path.join(link, 'packages', 'api'));
    index(base);
    expect(await resolveRepoOption('.')).toBe(root);
  });

  it('treats a folder whose index cannot be read as not indexed', async () => {
    standIn(sub);
    indexed.hasIndex.mockImplementation(async (folder) => {
      if (folder === root) return true;
      throw new Error('EACCES');
    });
    expect(await resolveRepoOption('.')).toBe(root);
  });
});
