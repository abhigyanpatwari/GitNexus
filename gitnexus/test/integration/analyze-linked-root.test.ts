import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import lbug from '@ladybugdb/core';
import { expect, it } from 'vitest';
import { cliAnalysisEnv, CLI_SPAWN_PREFIX } from '../helpers/cli-entry.js';

// #4851: analyze scanned nothing through a link it could not resolve, reported
// success, and replaced a good index with an empty one.
it('keeps the index when the linked repository root cannot be resolved', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-linked-root-'));
  const repo = path.join(root, 'repo');
  const link = path.join(root, 'link');
  const preload = path.join(root, 'fail-realpath.mjs');
  const env = cliAnalysisEnv({
    GITNEXUS_HOME: path.join(root, 'home'),
    GITNEXUS_SHARED_STORE: 'off',
    GITNEXUS_WORKER_READY_TIMEOUT_MS: '60000',
  });
  // Pass the link as an argument: a POSIX process started in it sees the real path.
  const analyze = (nodeArgs: string[] = []) =>
    spawnSync(
      process.execPath,
      [...nodeArgs, ...CLI_SPAWN_PREFIX, 'analyze', link, '--index-only', '--no-share', '--force'],
      { cwd: root, env: { ...env, GN_TEST_LINK: link }, encoding: 'utf8', timeout: 90_000 },
    );
  // Cold read of the persisted graph, not only of its recorded statistics.
  const indexedFunctions = async () => {
    const db = new lbug.Database(path.join(repo, '.gitnexus/lbug'), 256 * 1024 * 1024, false, true);
    const conn = new lbug.Connection(db);
    try {
      const result = await conn.query('MATCH (f:Function) RETURN f.filePath AS filePath');
      const cursor = Array.isArray(result) ? result[0] : result;
      const rows = await cursor.getAll();
      cursor.close();
      return rows.map((row) => row.filePath);
    } finally {
      await conn.close();
      await db.close();
    }
  };
  const index = async () => {
    const meta = await fs.readFile(path.join(repo, '.gitnexus', 'gitnexus.json'), 'utf8');
    return { stats: JSON.parse(meta).stats, functions: await indexedFunctions() };
  };
  try {
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src', 'main.ts'), 'export function main() {}\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q');
    git('add', '.');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '-qm', 'x');
    await fs.symlink(repo, link, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(
      preload,
      `import fs from 'node:fs/promises';
const realpath = fs.realpath;
fs.realpath = async (target, options) => {
  if (String(target) === process.env.GN_TEST_LINK)
    throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
  return realpath(target, options);
};
`,
    );

    const first = analyze();
    expect(first.status, first.stderr).toBe(0);
    const indexed = await index();
    expect(indexed).toMatchObject({ stats: { files: 1 }, functions: ['src/main.ts'] });

    const failed = analyze(['--import', pathToFileURL(preload).href]);
    expect(failed.status).not.toBe(0);
    expect(failed.stdout + failed.stderr).toContain('EIO: injected');
    expect(await index()).toEqual(indexed);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 240_000);
