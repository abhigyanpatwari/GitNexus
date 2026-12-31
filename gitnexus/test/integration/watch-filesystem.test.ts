import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_CONFIG_WATCH_PATH,
  startWatchFileLoop,
  type WatchFileLoop,
} from '../../src/cli/analyze-watch.js';
import { WATCH_FULL_REFRESH_PATH } from '../../src/cli/watch-queue.js';
import { cleanupTempDir } from '../helpers/test-db.js';
import { linkTestFile } from '../helpers/file-symlink.js';

const tempDirs: string[] = [];
const loops: WatchFileLoop[] = [];
const refreshErrors: unknown[] = [];

function recordRefreshError(error: unknown): void {
  // The queue catches errors thrown by its reporter and can retry successfully.
  refreshErrors.push(error);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for watcher event after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function makeRepo(): Promise<string> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-watch-fs-'));
  tempDirs.push(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  return repo;
}

async function observeModuleEvents(repo: string) {
  const events: string[] = [];
  const loop = await startWatchFileLoop(
    repo,
    30,
    async (paths) => {
      events.push(...paths);
    },
    recordRefreshError,
  );
  loops.push(loop);
  return { events, loop };
}

// Notifications for different paths can settle in either order. Allow
// awaitWriteFinish (100 ms plus polling) to deliver before draining the queue.
async function settleWatch(loop: WatchFileLoop) {
  await new Promise((resolve) => setTimeout(resolve, 200));
  await loop.waitForIdle();
  expect(refreshErrors).toEqual([]);
}

async function observeModuleEdits(repo: string) {
  const { events, loop } = await observeModuleEvents(repo);
  return async (file: string, contents?: string) => {
    events.length = 0;
    const absolute = path.join(repo, file);
    if (contents === undefined) await fs.unlink(absolute);
    else await fs.writeFile(absolute, contents);
    await waitFor(() => events.includes(file));
    await settleWatch(loop);
    return [...new Set(events)];
  };
}

afterEach(async () => {
  await Promise.all(loops.splice(0).map((loop) => loop.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => cleanupTempDir(dir)));
  vi.unstubAllEnvs();
  expect(refreshErrors.splice(0)).toEqual([]);
});

describe('watch filesystem integration', () => {
  it('watches a newly declared build-module child and ignores neighboring outputs', async () => {
    const repo = await makeRepo();
    const owner = path.join(repo, 'src/build.rs');
    const child = 'src/build/proof.rs';
    await fs.mkdir(path.join(repo, 'src/build'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'mod build; fn main() {}\n');
    await fs.writeFile(owner, '// No modules yet.\n');
    await fs.writeFile(path.join(repo, child), 'pub fn value() {}\n');
    await fs.writeFile(path.join(repo, 'src/build/output.rs'), 'mod unrelated {}\n');
    const { events, loop } = await observeModuleEvents(repo);
    await fs.writeFile(owner, 'mod proof;\n');
    await waitFor(() => events.includes('src/build.rs'));
    await fs.writeFile(path.join(repo, child), 'pub fn edited() {}\n');
    await fs.writeFile(path.join(repo, 'src/build/output.rs'), 'mod generated {}\n');
    await waitFor(() => events.includes(child));
    await settleWatch(loop);
    expect(events).not.toContain('src/build/output.rs');
  });

  it.each([
    ['.gitignore', 'src/build.rs'],
    ['.gitnexusignore', 'src/build.rs'],
    ['.gitignore', 'src/build/mod.rs'],
    ['.gitnexusignore', 'src/build/'],
  ])('tracks the presence of a competing owner excluded by %s (%s)', async (control, rule) => {
    const repo = await makeRepo();
    const excluded = rule.endsWith('/') ? rule + 'mod.rs' : rule;
    const child = 'src/build/part.rs';
    const owner = path.join(repo, excluded);
    const marker = path.join(repo, 'marker.ts');
    await fs.mkdir(path.join(repo, 'src/build'), { recursive: true });
    await fs.writeFile(path.join(repo, control), rule + '\n');
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod build;\n');
    await fs.writeFile(path.join(repo, 'src/build.rs'), 'mod part;\n');
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod part;\n');
    await fs.writeFile(path.join(repo, child), 'pub fn read() {}\n');
    await fs.writeFile(marker, 'export {};\n');
    const { events, loop } = await observeModuleEvents(repo);

    // Changes to ignored content cannot remove the conflict.
    await fs.writeFile(owner, 'mod other;\n');
    await fs.writeFile(marker, 'export const first = 1;\n');
    await waitFor(() => events.includes('marker.ts'));
    await settleWatch(loop);
    expect(events).not.toContain(excluded);

    await fs.unlink(owner);
    await waitFor(() => events.includes(excluded));
    events.length = 0;
    await fs.writeFile(path.join(repo, child), 'pub fn selected() {}\n');
    if (rule.endsWith('/')) {
      await fs.writeFile(marker, 'export const ignored = 0;\n');
      await waitFor(() => events.includes('marker.ts'));
      await settleWatch(loop);
      expect(events).not.toContain(child);
    } else {
      await waitFor(() => events.includes(child));
    }

    events.length = 0;
    await fs.writeFile(owner, 'mod part;\n');
    await waitFor(() => events.includes(excluded));
    await fs.writeFile(path.join(repo, child), 'pub fn ambiguous() {}\n');
    await fs.writeFile(marker, 'export const second = 2;\n');
    await waitFor(() => events.includes('marker.ts'));
    await settleWatch(loop);
    expect(events).not.toContain(child);
  });

  it.each([
    ['src/build/part.rs', 'src/build/part.rs'],
    ['src/build/part/', 'src/build/part/mod.rs'],
  ])('refreshes only on removal or creation of a child hidden by %s', async (rule, hidden) => {
    const repo = await makeRepo();
    await fs.mkdir(path.join(repo, 'src/build/part'), { recursive: true });
    await fs.writeFile(path.join(repo, '.gitignore'), rule + '\n');
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod build;\n');
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod part;\n');
    await fs.writeFile(path.join(repo, 'src/build/part.rs'), '');
    await fs.writeFile(path.join(repo, 'src/build/part/mod.rs'), '');
    const { events, loop } = await observeModuleEvents(repo);
    const file = path.join(repo, hidden);
    await fs.writeFile(file, 'pub fn read() {}\n');
    await fs.writeFile(path.join(repo, 'src/build/part/copied.rs'), '');
    await fs.writeFile(path.join(repo, 'marker.ts'), 'export {};\n');
    await waitFor(() => events.includes('marker.ts'));
    await settleWatch(loop);
    expect(events).not.toContain(hidden);
    expect(events).not.toContain('src/build/part/copied.rs');
    await fs.unlink(file);
    await waitFor(() => events.includes(hidden));
    events.length = 0;
    await fs.writeFile(file, '');
    await waitFor(() => events.includes(hidden));
  });

  it('reports content edits after a regular file replaces a candidate symlink', async ({
    skip,
  }) => {
    const repo = await makeRepo();
    await fs.mkdir(path.join(repo, 'src/build'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod build;\n');
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod part;\n');
    await fs.writeFile(path.join(repo, 'src/other.rs'), '');
    const child = 'src/build/part.rs';
    await linkTestFile('../other.rs', path.join(repo, child), skip);
    const edit = await observeModuleEdits(repo);
    expect(await edit(child)).toEqual([child]);
    expect(await edit(child, '')).toEqual([child]);
    expect(await edit(child, 'pub fn read() {}\n')).toEqual([child]);
  });

  it('rearms ignored alternatives when explicit paths become one implicit declaration', async () => {
    const repo = await makeRepo();
    const owner = 'src/build/mod.rs';
    const hidden = 'src/build/part/mod.rs';
    await fs.mkdir(path.join(repo, 'src/build/part'), { recursive: true });
    await fs.writeFile(path.join(repo, '.gitignore'), hidden + '\n');
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod build;\n');
    await fs.writeFile(
      path.join(repo, owner),
      '#[path = "part.rs"] mod a;\n#[path = "part/mod.rs"] mod b;\n',
    );
    await fs.writeFile(path.join(repo, 'src/build/part.rs'), '');
    await fs.writeFile(path.join(repo, hidden), '');
    const edit = await observeModuleEdits(repo);
    expect(await edit(owner, 'mod part;\n')).toEqual([owner]);
    expect(await edit(hidden)).toEqual([hidden]);
    expect(await edit(hidden, '')).toEqual([hidden]);
  });

  it('starts watching nested files when a selected child declares a module', async () => {
    const repo = await makeRepo();
    const child = 'src/build/part.rs';
    const nested = 'src/build/part/details.rs';
    await fs.mkdir(path.join(repo, 'src/build/part'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod build;\n');
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod part;\n');
    await fs.writeFile(path.join(repo, child), '');
    await fs.writeFile(path.join(repo, nested), '');
    const edit = await observeModuleEdits(repo);
    expect(await edit(child, 'mod details;\n')).toEqual([child]);
    expect(await edit(nested, 'pub fn value() {}\n')).toEqual([nested]);
  });

  it('fails startup and closes the watcher when the initial analysis fails', async () => {
    const repo = await makeRepo();
    const onError = vi.fn();

    await expect(
      startWatchFileLoop(
        repo,
        25,
        async () => {
          throw new Error('initial analysis failed');
        },
        onError,
      ),
    ).rejects.toThrow('initial analysis failed');
    expect(onError).not.toHaveBeenCalled();
  });

  it('updates declared children when an owner symlink target is edited or replaced', async ({
    skip,
  }) => {
    const repo = await makeRepo();
    const owner = path.join(repo, 'src/build.rs');
    const first = 'src/build/first.rs';
    const second = 'src/build/second.rs';
    await fs.mkdir(path.join(repo, 'src/build'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'mod build; fn main() {}\n');
    await fs.writeFile(path.join(repo, 'decls.rs'), '// Empty module.\n');
    await fs.writeFile(path.join(repo, 'other.rs'), 'mod second;\n');
    await linkTestFile('../decls.rs', owner, skip);
    for (const child of [first, second])
      await fs.writeFile(path.join(repo, child), 'pub fn value() {}\n');
    const { events, loop } = await observeModuleEvents(repo);
    await fs.writeFile(path.join(repo, 'decls.rs'), 'mod first;\n');
    await waitFor(() => events.includes('decls.rs'));
    await fs.writeFile(path.join(repo, first), 'pub fn selected_first() {}\n');
    await waitFor(() => events.includes(first));
    events.length = 0;
    await linkTestFile('../other.rs', owner + '.new', skip);
    await fs.rename(owner + '.new', owner);
    await waitFor(() => events.includes('src/build.rs'));
    await fs.writeFile(path.join(repo, first), 'pub fn retired() {}\n');
    await fs.writeFile(path.join(repo, second), 'pub fn selected_second() {}\n');
    await waitFor(() => events.includes(second));
    await settleWatch(loop);
    expect(events).not.toContain(first);
  });

  it('never enqueues analyzer-owned .gitnexus writes created by the initial refresh', async () => {
    const repo = await makeRepo();
    const batches: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
        if (paths.length === 0) {
          await fs.mkdir(path.join(repo, '.gitnexus'), { recursive: true });
          await fs.writeFile(path.join(repo, '.gitnexus', 'gitnexus.json'), '{}\n', 'utf8');
          await fs.writeFile(path.join(repo, '.gitnexus', 'lbug'), 'index bytes', 'utf8');
        }
      },
      recordRefreshError,
    );
    loops.push(loop);

    await settleWatch(loop);

    expect(batches).toEqual([[]]);
  });

  it('coalesces indexed add/change/rename/delete events and stops cleanly', async () => {
    const repo = await makeRepo();
    const batches: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      30,
      async (paths) => {
        batches.push([...paths]);
      },
      recordRefreshError,
    );
    loops.push(loop);
    expect(batches).toEqual([[]]);

    await fs.writeFile(path.join(repo, 'README.md'), '# One', 'utf8');
    await fs.writeFile(path.join(repo, 'src.ts'), 'export const one = 1;', 'utf8');
    await fs.writeFile(path.join(repo, 'src.ts'), 'export const one = 2;', 'utf8');
    await waitFor(() => batches.flat().includes('README.md') && batches.flat().includes('src.ts'));

    await fs.rename(path.join(repo, 'src.ts'), path.join(repo, 'renamed.ts'));
    await waitFor(() => batches.flat().includes('renamed.ts'));
    await fs.rm(path.join(repo, 'renamed.ts'));
    await waitFor(() => batches.flat().filter((entry) => entry === 'renamed.ts').length >= 2);

    expect(batches.flat()).toEqual(expect.arrayContaining(['README.md', 'src.ts', 'renamed.ts']));
    await loop.close();
    loops.pop();
    const countAfterClose = batches.length;
    await fs.writeFile(path.join(repo, 'after-close.ts'), 'export {};', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(batches).toHaveLength(countAfterClose);
  });

  it('queues edits during refresh, recovers after failure, and ignores external symlinks', async () => {
    const repo = await makeRepo();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-watch-outside-'));
    tempDirs.push(outside);
    await fs.symlink(
      outside,
      path.join(repo, 'external'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const successful: string[][] = [];
    const errors: string[][] = [];
    let failNext = false;
    let releaseRefresh: (() => void) | undefined;
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        if (failNext) {
          failNext = false;
          throw new Error('injected refresh failure');
        }
        successful.push([...paths]);
        if (paths.includes('first.ts')) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
        }
      },
      (_error, paths) => errors.push([...paths]),
    );
    loops.push(loop);

    await fs.writeFile(path.join(repo, 'first.ts'), 'export const first = 1;', 'utf8');
    await waitFor(() => releaseRefresh !== undefined);
    await fs.writeFile(path.join(repo, 'during.ts'), 'export const during = 1;', 'utf8');
    releaseRefresh!();
    await waitFor(() => successful.flat().includes('during.ts'));

    failNext = true;
    await fs.writeFile(path.join(repo, 'fails.ts'), 'export const fail = 1;', 'utf8');
    await waitFor(() => errors.length === 1);
    await waitFor(() => successful.flat().includes('fails.ts'));
    await fs.writeFile(path.join(repo, 'retry.ts'), 'export const retry = 1;', 'utf8');
    await waitFor(() => successful.flat().includes('retry.ts'));

    const beforeExternal = successful.length + errors.length;
    await fs.writeFile(path.join(outside, 'outside.ts'), 'export const outside = 1;', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(successful.length + errors.length).toBe(beforeExternal);
  });

  it('reloads gitignore rules before processing subsequent file events', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, '.gitignore'), 'blocked.ts\n', 'utf8');
    const batches: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
      },
      recordRefreshError,
    );
    loops.push(loop);

    await fs.writeFile(path.join(repo, 'blocked.ts'), 'export const blocked = 1;', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(batches.flat()).not.toContain('blocked.ts');

    await fs.writeFile(path.join(repo, '.gitignore'), '', 'utf8');
    await waitFor(() => batches.flat().includes('.gitignore'));
    await fs.writeFile(path.join(repo, 'blocked.ts'), 'export const blocked = 2;', 'utf8');
    await waitFor(() => batches.flat().includes('blocked.ts'));
  });

  it.each([
    { mode: 'environment default', env: undefined, noGitignore: undefined },
    { mode: 'explicit false overriding the environment', env: '1', noGitignore: false },
  ])(
    'reloads nested gitignore coverage with $mode',
    async ({ env, noGitignore }) => {
      vi.stubEnv('GITNEXUS_NO_GITIGNORE', env);
      const repo = await makeRepo();
      await fs.writeFile(path.join(repo, '.gitignore'), 'scratch/\n');
      await fs.mkdir(path.join(repo, 'pkg', 'scratch'), { recursive: true });
      const nestedIgnore = path.join(repo, 'pkg', '.gitignore');
      await fs.writeFile(nestedIgnore, '!scratch/\n/.gitignore\nblocked.ts\n');
      const batches: string[][] = [];
      const loop = await startWatchFileLoop(
        repo,
        25,
        async (paths) => {
          batches.push([...paths]);
        },
        recordRefreshError,
        undefined,
        undefined,
        noGitignore,
      );
      loops.push(loop);

      await fs.writeFile(path.join(repo, 'pkg', 'blocked.ts'), 'export const blocked = 1;');
      await fs.writeFile(path.join(repo, 'pkg', 'scratch', 'one.ts'), 'export const one = 1;');
      await waitFor(() => batches.flat().includes('pkg/scratch/one.ts'));
      expect(batches.flat()).not.toContain('pkg/blocked.ts');

      const controlEvents = () =>
        batches.flat().filter((entry) => entry === 'pkg/.gitignore').length;

      await fs.writeFile(nestedIgnore, '!scratch/\n/.gitignore\n');
      await waitFor(() => controlEvents() === 1);
      await fs.writeFile(path.join(repo, 'pkg', 'blocked.ts'), 'export const blocked = 2;');
      await waitFor(() => batches.flat().includes('pkg/blocked.ts'));

      await fs.unlink(nestedIgnore);
      await waitFor(() => controlEvents() === 2);
      await fs.writeFile(path.join(repo, 'pkg', 'scratch', 'two.ts'), 'export const two = 2;');
      await fs.writeFile(path.join(repo, 'pkg', 'marker.ts'), 'export const marker = 1;');
      await waitFor(() => batches.flat().includes('pkg/marker.ts'));
      expect(batches.flat()).not.toContain('pkg/scratch/two.ts');

      await fs.writeFile(nestedIgnore, '!scratch/\n');
      await waitFor(() => controlEvents() === 3);
      await fs.writeFile(path.join(repo, 'pkg', 'scratch', 'two.ts'), 'export const two = 3;');
      await waitFor(() => batches.flat().includes('pkg/scratch/two.ts'));
    },
    15_000,
  );

  it('does not refresh for Git ignore edits when Git ignore rules are disabled', async () => {
    vi.stubEnv('GITNEXUS_NO_GITIGNORE', '1');
    const repo = await makeRepo();
    await fs.mkdir(path.join(repo, 'pkg'));
    const rootIgnore = path.join(repo, '.gitignore');
    const nestedIgnore = path.join(repo, 'pkg', '.gitignore');
    const nexusIgnore = path.join(repo, '.gitnexusignore');
    await fs.writeFile(rootIgnore, 'ignored-by-git.ts\n');
    await fs.writeFile(nestedIgnore, 'ignored-by-git.ts\n');
    await fs.writeFile(nexusIgnore, '!**/.gitignore\nblocked.ts\n');

    const batches: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
      },
      recordRefreshError,
    );
    loops.push(loop);

    await fs.writeFile(rootIgnore, 'still-ignored-by-git.ts\n');
    await fs.writeFile(nestedIgnore, 'still-ignored-by-git.ts\n');
    await fs.writeFile(path.join(repo, 'still-ignored-by-git.ts'), 'export {};');
    await waitFor(() => batches.flat().includes('still-ignored-by-git.ts'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await loop.waitForIdle();
    expect(batches.flat()).not.toContain('.gitignore');
    expect(batches.flat()).not.toContain('pkg/.gitignore');

    await fs.writeFile(nexusIgnore, '');
    await waitFor(() => batches.flat().includes('.gitnexusignore'));
    await fs.writeFile(path.join(repo, 'blocked.ts'), 'export {};');
    await waitFor(() => batches.flat().includes('blocked.ts'));
  }, 15_000);

  it('reports writes issued the instant a gitignore reload re-arms the watcher', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, '.gitignore'), 'blocked.ts\n', 'utf8');
    await fs.writeFile(path.join(repo, 'blocked.ts'), 'export const blocked = 1;', 'utf8');
    await fs.writeFile(path.join(repo, 'tracked.ts'), 'export const tracked = 1;', 'utf8');
    const batches: string[][] = [];
    let rewritten = false;
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
        // Writing from inside the refresh puts these rewrites right after the
        // re-arm returns. Polling from the test body instead would leave enough
        // slack for a watcher that is not armed yet to look armed.
        if (paths.includes('.gitignore') && !rewritten) {
          rewritten = true;
          await fs.writeFile(path.join(repo, 'blocked.ts'), 'export const blocked = 2;', 'utf8');
          await fs.writeFile(path.join(repo, 'tracked.ts'), 'export const tracked = 2;', 'utf8');
        }
      },
      recordRefreshError,
    );
    loops.push(loop);

    await fs.writeFile(path.join(repo, '.gitignore'), '', 'utf8');
    await waitFor(
      () => batches.flat().includes('blocked.ts') && batches.flat().includes('tracked.ts'),
    );
  });

  it('keeps the last valid ignore predicate after an oversized reload and later recovers', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, '.gitignore'), 'blocked.ts\n', 'utf8');
    const batches: string[][] = [];
    const errors: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
      },
      (_error, paths) => errors.push([...paths]),
    );
    loops.push(loop);

    await fs.writeFile(path.join(repo, '.gitignore'), 'x'.repeat(1024 * 1024 + 1), 'utf8');
    await waitFor(() => errors.flat().includes('.gitignore'));
    await waitFor(() => errors.length >= 2);
    await fs.writeFile(path.join(repo, 'other.ts'), 'export const other = 1;', 'utf8');
    await waitFor(() => errors.flat().includes('other.ts'));
    expect(batches.flat()).not.toContain('other.ts');
    await fs.writeFile(path.join(repo, 'blocked.ts'), 'export const blocked = 1;', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(batches.flat()).not.toContain('blocked.ts');

    await fs.writeFile(path.join(repo, '.gitignore'), '', 'utf8');
    await waitFor(() => batches.flat().includes('.gitignore'));
    await fs.writeFile(path.join(repo, 'blocked.ts'), 'export const blocked = 2;', 'utf8');
    await waitFor(() => batches.flat().includes('blocked.ts'));
  });

  it('observes root control files even when gitignore excludes them', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, '.gitignore'), '.gitnexusrc\n', 'utf8');
    const batches: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
      },
      recordRefreshError,
    );
    loops.push(loop);

    await fs.writeFile(path.join(repo, '.gitnexusrc'), '{}\n', 'utf8');
    await waitFor(() => batches.flat().includes('.gitnexusrc'));
  });

  it('reloads on edit, atomic replacement and removal of the external GITNEXUS_RC file', async () => {
    const repo = await makeRepo();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-watch-rc-'));
    tempDirs.push(outside);
    const rc = path.join(outside, 'service.json');
    await fs.writeFile(rc, '{}\n', 'utf8');
    await fs.writeFile(path.join(outside, 'unrelated.json'), '{}\n', 'utf8');
    const batches: string[][] = [];
    const loop = await startWatchFileLoop(
      repo,
      25,
      async (paths) => {
        batches.push([...paths]);
      },
      recordRefreshError,
      undefined,
      rc,
    );
    loops.push(loop);
    const configReloads = () =>
      batches.filter((batch) => batch.includes(EXTERNAL_CONFIG_WATCH_PATH)).length;

    await fs.writeFile(rc, '{"skipSkills": true}\n', 'utf8');
    await waitFor(() => configReloads() >= 1);

    // Editor-style save: write a sibling, then rename it over the original.
    const staged = path.join(outside, 'service.json.tmp');
    await fs.writeFile(staged, '{"skipSkills": false}\n', 'utf8');
    await fs.rename(staged, rc);
    await waitFor(() => configReloads() >= 2);

    await fs.rm(rc);
    await waitFor(() => configReloads() >= 3);

    // Siblings of the config file never reach the queue.
    await fs.writeFile(path.join(outside, 'unrelated.json'), '{"x": 1}\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(batches.flat().filter((entry) => entry !== EXTERNAL_CONFIG_WATCH_PATH)).toEqual([]);
  });

  describe.each(['files', 'reftable'])('with the %s ref format', (refFormat) => {
    // Older Git ignores the variable and uses files both times.
    beforeEach(() => {
      vi.stubEnv('GIT_DEFAULT_REF_FORMAT', refFormat);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(['repository', 'linked worktree'])(
      'refreshes when HEAD moves to another commit or branch in a %s',
      async (kind) => {
        const main = await makeRepo();
        const git = (cwd: string, ...args: string[]) =>
          execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
            cwd,
            stdio: 'pipe',
          });
        const commit = (cwd: string, message: string) =>
          git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
        // Without a log, only the branch itself changes.
        git(main, 'config', 'core.logAllRefUpdates', 'false');
        let repo = main;
        if (kind === 'linked worktree') {
          commit(main, 'initial');
          repo = path.join(
            await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-watch-wt-')),
            'linked',
          );
          tempDirs.push(path.dirname(repo));
          git(main, 'worktree', 'add', '-q', repo);
        }
        const { events, loop } = await observeModuleEvents(repo);

        const expectRefresh = async (change: () => void) => {
          events.length = 0;
          change();
          await waitFor(() => events.includes(WATCH_FULL_REFRESH_PATH));
          await settleWatch(loop);
          expect(events).toEqual([WATCH_FULL_REFRESH_PATH]);
        };

        // The first commit of a new repository creates the branch.
        await expectRefresh(() => commit(repo, 'one'));
        await expectRefresh(() => commit(repo, 'two'));
        await expectRefresh(() => git(repo, 'checkout', '-q', '-b', 'topic/other'));
        await expectRefresh(() => commit(repo, 'three'));

        // Packing moves the branch to another file, but HEAD stays the same.
        events.length = 0;
        git(repo, 'pack-refs', '--all');
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(events).toEqual([]);
        await expectRefresh(() => commit(repo, 'four'));
        await expectRefresh(() => git(repo, 'checkout', '-q', '--detach', 'HEAD~1'));
      },
      60_000,
    );
  });
});
