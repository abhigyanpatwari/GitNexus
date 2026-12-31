import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ readHeadIdentity: vi.fn<() => Promise<string | null>>() }));
vi.mock('../../src/storage/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/git.js')>()),
  readHeadIdentity: mocks.readHeadIdentity,
}));
import { startWatchFileLoop } from '../../src/cli/analyze-watch.js';
import { cleanupTempDir } from '../helpers/test-db.js';

let repo: string;
beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-watch-head-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});
afterEach(async () => {
  mocks.readHeadIdentity.mockReset();
  await cleanupTempDir(repo);
});

it('reads HEAD before the first refresh, so a commit during it is noticed', async () => {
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
  }
});

it('does not retry a failed refresh while closing waits for Git', async () => {
  let answer!: (head: string) => void;
  const pending = new Promise<string>((resolve) => (answer = resolve));
  mocks.readHeadIdentity.mockResolvedValueOnce('commit').mockReturnValue(pending);
  const refresh = vi.fn(async (paths: readonly string[]) => {
    if (paths.length > 0) throw new Error('the index may have changed');
  });
  let closing: Promise<void> | undefined;
  const loop = await startWatchFileLoop(repo, 10, refresh, () => {
    closing ??= loop.close();
  });
  try {
    await vi.waitFor(() => expect(mocks.readHeadIdentity).toHaveBeenCalledTimes(2), 5_000);
    await fs.writeFile(path.join(repo, 'a.ts'), 'export {};\n');
    await vi.waitFor(() => expect(closing).toBeDefined(), 5_000);
    // Longer than the delay before the first retry.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(refresh).toHaveBeenCalledTimes(2);
  } finally {
    answer('commit');
    await (closing ?? loop.close());
  }
});
