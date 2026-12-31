import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ readHeadIdentity: vi.fn<() => Promise<string | null>>() }));
vi.mock('../../src/storage/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/git.js')>()),
  readHeadIdentity: mocks.readHeadIdentity,
}));
import { startWatchFileLoop } from '../../src/cli/analyze-watch.js';
import { cleanupTempDir } from '../helpers/test-db.js';

it('reads HEAD before the first refresh, so a commit during it is noticed', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-watch-head-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  let answer!: (head: string) => void;
  mocks.readHeadIdentity.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  mocks.readHeadIdentity.mockResolvedValue('new commit');
  const refresh = vi.fn(async () => {});
  const starting = startWatchFileLoop(repo, 10, refresh, () => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(refresh).not.toHaveBeenCalled();
    answer('old commit');
    await starting;
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), 5_000);
  } finally {
    answer('old commit');
    await (await starting).close();
    await cleanupTempDir(repo);
  }
});
