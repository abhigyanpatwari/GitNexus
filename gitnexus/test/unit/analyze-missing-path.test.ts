import '../helpers/mock-analysis-host.js';
/**
 * `gitnexus analyze <path>` must refuse an invalid or inaccessible directory.
 * With --skip-git a mistyped path used to be created, receive AGENTS.md /
 * CLAUDE.md, and be registered as an empty indexed repository.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeCommand, analyzeOrWatchCommandWithRunnerIdentity } from '../../src/cli/analyze.js';
import * as host from '../../src/core/analysis-host-resources.js';
import * as git from '../../src/storage/git.js';
import type { AnalyzerRunnerIdentity } from '../../src/storage/repo-manager.js';

const runFullAnalysisMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/core/run-analyze.js', () => ({
  runFullAnalysis: runFullAnalysisMock,
}));

describe.each([{}, { skipGit: true }])('analyze invalid paths (options %j)', (options) => {
  let temp: string;
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    temp = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-analyze-path-'));
    // cwd and realpath return physical paths even when TMPDIR is a symlink.
    temp = realpathSync.native(temp);
    vi.stubEnv('GITNEXUS_HOME', path.join(temp, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', path.join(temp, 'index'));
    process.exitCode = undefined;
    runFullAnalysisMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
    process.exitCode = originalExitCode;
  });

  const expectRefusal = async (target: string | undefined, problem: string, watch = false) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('Invalid input reached Git discovery');
    });
    if (watch) {
      await analyzeOrWatchCommandWithRunnerIdentity({} as AnalyzerRunnerIdentity, target, {
        ...options,
        watch,
      });
    } else {
      await analyzeCommand(target, options);
    }

    expect(process.exitCode).toBe(1);
    const diagnostic = target === '' ? `  ${problem}\n` : `  ${problem}: ${target ?? '.'}\n`;
    expect(watch ? stderr : log).toHaveBeenCalledWith(diagnostic);
    expect(watch ? log : stderr).not.toHaveBeenCalledWith(diagnostic);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
  };

  it.each([false, true])('rejects an explicit empty path (watch=%s)', async (watch) => {
    const getRoot = vi.spyOn(git, 'getGitRoot').mockReturnValue(null);
    await expectRefusal('', 'Path must not be empty.', watch);
    expect(getRoot).not.toHaveBeenCalled();
    expect(readdirSync(temp)).toEqual([]);
  });

  it.each([false, true])('pins the implicit cwd before yielding (watch=%s)', async (watch) => {
    const cwd = process.cwd();
    const nested = path.join(temp, 'project', 'nested');
    mkdirSync(nested, { recursive: true });
    const getRoot = vi.spyOn(git, 'getGitRoot').mockImplementation((dir) => path.dirname(dir));
    const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('stop at Git discovery');
    });
    try {
      process.chdir(nested);
      const expected = process.cwd();
      const pending = watch
        ? analyzeOrWatchCommandWithRunnerIdentity({} as AnalyzerRunnerIdentity, undefined, {
            ...options,
            watch,
          })
        : analyzeCommand(undefined, options);
      process.chdir(temp);
      await expect(pending).rejects.toThrow('stop at Git discovery');
      if (watch || !options.skipGit) {
        expect(getRoot).toHaveBeenCalledWith(expected);
        expect(check).toHaveBeenCalledWith(path.dirname(expected));
      } else {
        expect(getRoot).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledWith(expected);
      }
    } finally {
      process.chdir(cwd);
    }
  });

  it.skipIf(process.platform === 'win32')('pins a relative path before yielding', async () => {
    const cwd = process.cwd();
    const first = path.join(temp, 'first');
    const second = path.join(temp, 'second');
    mkdirSync(path.join(first, 'repo'), { recursive: true });
    mkdirSync(path.join(second, 'repo'), { recursive: true });
    const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('stop at Git discovery');
    });
    try {
      process.chdir(first);
      const expected = path.join(process.cwd(), 'repo');
      const pending = analyzeCommand('repo', options);
      process.chdir(second);
      await expect(pending).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenCalledWith(expected);
    } finally {
      process.chdir(cwd);
    }
  });

  it('refuses a relative path when cwd is unavailable', async () => {
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('cwd removed'), { code: 'ENOENT' });
    });
    await expectRefusal('repo', 'Path does not exist', true);
  });

  it.skipIf(process.platform === 'win32').each(['missing', 'file.txt'])(
    'rejects %s/.. before normalization',
    async (component) => {
      writeFileSync(path.join(temp, 'file.txt'), 'not a directory');
      // path.join would erase the invalid component before the test runs.
      await expectRefusal(`${temp}/${component}/..`, 'Path does not exist');
      expect(readdirSync(temp)).toEqual(['file.txt']);
    },
  );

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
    'does not validate a replacement folder at a cached working directory path',
    async () => {
      const cwd = process.cwd();
      const work = path.join(temp, 'work');
      const moved = path.join(temp, 'moved');
      mkdirSync(work);
      try {
        process.chdir(work);
        expect(process.cwd()).toBe(work);
        await fs.rename(work, moved);
        mkdirSync(path.join(work, 'repo'), { recursive: true });
        mkdirSync('repo', { mode: 0o400 });
        await expectRefusal('repo', 'Cannot access path (EACCES)');
        await fs.chmod('repo', 0o700);
        const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
          throw new Error('stop at Git discovery');
        });
        await expect(analyzeCommand('repo', options)).rejects.toThrow('stop at Git discovery');
        expect(check).toHaveBeenCalledWith(path.join(moved, 'repo'));
      } finally {
        process.chdir(cwd);
      }
    },
  );

  it.runIf(process.platform === 'linux')('rejects overlong paths before folding dots', async () => {
    const dots = '/.'.repeat(2048);
    for (const target of [temp + dots, '.' + dots]) {
      await expectRefusal(target, 'Cannot access path (ENAMETOOLONG)');
    }
    expect(readdirSync(temp)).toEqual([]);
  });

  it.runIf(process.platform === 'linux').each([
    ['.', '.' + '/.'.repeat(2047)],
    ['repo', 'a/../'.repeat(818) + 'repo'],
    ['repos', 'a/../'.repeat(818) + 'repos'],
  ])('keeps %s traversable near PATH_MAX', async (expected, input) => {
    const cwd = process.cwd();
    const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('stop at Git discovery');
    });
    mkdirSync(path.join(temp, 'a'));
    mkdirSync(path.join(temp, expected), { recursive: true });
    try {
      process.chdir(temp);
      await expect(analyzeCommand(input, options)).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenCalledWith(path.resolve(expected));
    } finally {
      process.chdir(cwd);
    }
  });

  it.runIf(process.platform === 'linux').each([
    // The traversal check ("/.") fits, but Git discovery ("/.git") would not.
    { length: 4091, hop: false },
    { length: 4094, hop: false },
    { length: 4096, hop: false },
    { length: 4094, hop: true },
  ])(
    'handles a parent hop expanding to $length bytes (symlink to child: $hop)',
    async ({ length, hop }) => {
      const project = path.join(temp, 'project');
      const link = path.join(temp, 'link');
      let parent = await fs.realpath(temp);
      while (Buffer.byteLength(parent) < 3900) parent = path.join(parent, 'p'.repeat(99));
      const name = 'r'.repeat(length - Buffer.byteLength(parent) - 1);
      const alias = path.join(hop ? temp : link, name);
      const leaf = path.join(link, name);
      mkdirSync(path.join(parent, 'child'), { recursive: true });
      mkdirSync(path.join(project, '.git'), { recursive: true });
      await fs.symlink(parent, link);
      await fs.symlink(project, leaf);
      if (hop) {
        await fs.symlink(path.join(parent, 'child'), path.join(temp, 'hop'));
        await fs.symlink(project, alias);
      }

      const hasGitDir = git.hasGitDir;
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation((dir) => {
        expect(hasGitDir(dir)).toBe(true);
        throw new Error('stop at Git discovery');
      });
      try {
        const input = hop ? `${temp}/hop/../${name}` : `${link}/child/../${name}`;
        await expect(analyzeCommand(input, options)).rejects.toThrow('stop at Git discovery');
        expect(check).toHaveBeenCalledWith(alias);
        if (hop) {
          // A missing or unrelated lexical path must not hide the physical project.
          await fs.unlink(alias);
          await expect(analyzeCommand(input, options)).rejects.toThrow('stop at Git discovery');
          expect(check).toHaveBeenLastCalledWith(project);
          mkdirSync(alias);
          await expect(analyzeCommand(input, options)).rejects.toThrow('stop at Git discovery');
          expect(check).toHaveBeenLastCalledWith(project);
        } else if (length === 4091) {
          // The reverse case: folding a relative spelling produces a long alias
          // but the symlink's physical project has room for Git discovery.
          const cwd = process.cwd();
          mkdirSync(path.join(project, 'child'));
          try {
            process.chdir(temp);
            const relative = path.relative(temp, path.join(parent, name));
            await expect(analyzeCommand(relative + '/child/..', options)).rejects.toThrow(
              'stop at Git discovery',
            );
            expect(check).toHaveBeenLastCalledWith(project);
          } finally {
            process.chdir(cwd);
          }
        } else if (length === 4096) {
          // The expanded prefix itself can be too long for realpath.
          await fs.unlink(leaf);
          mkdirSync(path.join(link, 'child', '.git'));
          await fs.symlink('child', leaf);
          await expect(analyzeCommand(leaf + '/../child', options)).rejects.toThrow(
            'stop at Git discovery',
          );
          expect(check).toHaveBeenLastCalledWith(path.join(link, 'child'));
        }
      } finally {
        // Recursive cleanup via the physical directory would itself exceed PATH_MAX.
        await fs.unlink(leaf);
      }
    },
  );

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
    'follows relative and absolute links out of a directory whose parent lost traversal permission',
    async () => {
      const cwd = process.cwd();
      const closed = path.join(temp, 'closed');
      const here = path.join(closed, 'here');
      const repo = path.join(temp, 'repo');
      const dest = path.join(repo, 'a', 'b');
      mkdirSync(here, { recursive: true });
      mkdirSync(path.join(dest, 'child'), { recursive: true });
      await fs.symlink(dest, path.join(here, 'step'));
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
        throw new Error('stop at Git discovery');
      });
      try {
        process.chdir(here);
        await fs.chmod(closed, 0);
        await expect(analyzeCommand('step/../../../repo', options)).rejects.toThrow(
          'stop at Git discovery',
        );
        expect(check).toHaveBeenCalledWith(repo);
        const throughCwd = '/proc/self/cwd/step';
        await expect(analyzeCommand(throughCwd + '/child/..', options)).rejects.toThrow(
          'stop at Git discovery',
        );
        expect([throughCwd, dest]).toContain(check.mock.calls.at(-1)?.[0]);
        // A direct relative link works even when its absolute spelling cannot be traversed.
        await expect(analyzeCommand('step', options)).rejects.toThrow('stop at Git discovery');
        expect(check).toHaveBeenLastCalledWith(dest);
        // The destination itself must still allow traversal, including in watch mode.
        await fs.chmod(dest, 0o400);
        await expectRefusal('./step', 'Cannot access path (EACCES)', true);
      } finally {
        await fs.chmod(dest, 0o700);
        await fs.chmod(closed, 0o700);
        process.chdir(cwd);
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'keeps a usable alias for a non-UTF-8 parent',
    async () => {
      const raw = Buffer.concat([Buffer.from(temp + '/parent-'), Buffer.from([0xff])]);
      const alias = path.join(temp, 'alias');
      await fs.mkdir(Buffer.concat([raw, Buffer.from('/child')]), { recursive: true });
      await fs.symlink(raw, alias);
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
        throw new Error('stop at Git discovery');
      });
      await expect(analyzeCommand(alias + '/child/..', options)).rejects.toThrow(
        'stop at Git discovery',
      );
      expect(check).toHaveBeenCalledWith(alias);
    },
  );

  // Linux permits non-UTF-8 filenames. Decoding 0xff as U+FFFD would select
  // the other directory, even though stat checked the symlink target.
  it.runIf(process.platform === 'linux')('refuses a lossy physical parent', async () => {
    const child = Buffer.concat([
      Buffer.from(`${temp}/parent-`),
      Buffer.from([0xff]),
      Buffer.from('/child'),
    ]);
    await fs.mkdir(child, { recursive: true });
    await fs.symlink(child, path.join(temp, 'link'));
    mkdirSync(path.join(temp, 'parent-\uFFFD'));
    const before = readdirSync(temp, { encoding: 'buffer' });
    await expectRefusal(
      `${temp}/link/..`,
      'Cannot access path (resolved parent is not valid UTF-8)',
    );
    expect(readdirSync(temp, { encoding: 'buffer' })).toEqual(before);
  });

  it.runIf(process.platform === 'linux')(
    'follows a symlink out of a non-UTF-8 parent',
    async () => {
      const raw = Buffer.concat([Buffer.from(temp + '/parent-'), Buffer.from([0xff])]);
      const child = Buffer.concat([raw, Buffer.from('/child')]);
      const repo = path.join(temp, 'project');
      mkdirSync(repo);
      await fs.mkdir(child, { recursive: true });
      await fs.symlink(child, path.join(temp, 'link'));
      await fs.symlink(repo, Buffer.concat([raw, Buffer.from('/repo')]));
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
        throw new Error('stop at Git discovery');
      });
      await expect(analyzeCommand(temp + '/link/../repo', options)).rejects.toThrow(
        'stop at Git discovery',
      );
      expect(check).toHaveBeenCalledWith(repo);
    },
  );

  describe.runIf(process.platform === 'linux')('from a non-UTF-8 working directory', () => {
    const cwd = process.cwd();

    beforeEach(async () => {
      const raw = Buffer.concat([Buffer.from(`${temp}/parent-`), Buffer.from([0xff])]);
      await fs.mkdir(raw);
      await fs.symlink(raw, path.join(temp, 'cwd'));
      process.chdir(path.join(temp, 'cwd'));
    });

    afterEach(() => process.chdir(cwd));

    it.each(['repo', undefined])(
      'refuses %s when decoding cwd would select another directory',
      async (input) => {
        mkdirSync(path.join(temp, 'parent-\uFFFD', 'repo'), { recursive: true });
        const getRoot = vi.spyOn(git, 'getGitRoot').mockReturnValue(null);
        await expectRefusal(
          input,
          input
            ? 'Path does not exist'
            : 'Cannot access path (working directory is not valid UTF-8)',
        );
        expect(getRoot).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      'checks a decoded cwd alias against the real project (same=%s)',
      async (same) => {
        const decoded = path.join(temp, 'parent-\uFFFD');
        mkdirSync('repo');
        if (!same) {
          mkdirSync(path.join(decoded, 'repo'), { recursive: true });
          await expectRefusal('repo', 'Cannot access path (working directory is not valid UTF-8)');
          return;
        }
        await fs.symlink(path.join(temp, 'cwd'), decoded);
        const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
          throw new Error('stop at Git discovery');
        });
        await expect(analyzeCommand('repo', options)).rejects.toThrow('stop at Git discovery');
        expect(check).toHaveBeenCalledWith(path.join(decoded, 'repo'));
      },
    );

    it.each([false, true])('follows the actual cwd symlink (decoded alias=%s)', async (alias) => {
      const repo = path.join(temp, 'project');
      const decoded = path.join(temp, 'parent-\uFFFD');
      mkdirSync(repo);
      await fs.symlink(repo, 'repo');
      if (alias) await fs.symlink(path.join(temp, 'cwd'), decoded);
      else mkdirSync(path.join(decoded, 'repo'), { recursive: true });
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
        throw new Error('stop at Git discovery');
      });
      const pending = analyzeCommand('repo', options);
      process.chdir(temp);
      await expect(pending).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenCalledWith(await fs.realpath(repo));
    });

    it('accepts a sibling whose physical parent is valid UTF-8', async () => {
      const repo = path.join(temp, 'repo');
      mkdirSync(repo);
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
        throw new Error('stop at Git discovery');
      });
      await expect(analyzeCommand('../repo', options)).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenCalledWith(await fs.realpath(repo));
    });
  });

  it.runIf(process.platform === 'linux')('accepts a literal U+FFFD in cwd', async () => {
    const parent = path.join(temp, 'parent-\uFFFD');
    mkdirSync(path.join(parent, 'repo'), { recursive: true });
    const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('stop at Git discovery');
    });
    const cwd = process.cwd();
    try {
      process.chdir(parent);
      await expect(analyzeCommand('repo', options)).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenCalledWith(path.join(process.cwd(), 'repo'));
    } finally {
      process.chdir(cwd);
    }
  });

  // Exercise Win32 resolution on every host without opening a real device or drive.
  const globalRoot = '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\demo';
  const deviceRoot = '\\\\.\\GLOBALROOT\\Device\\HarddiskVolume3\\demo';
  const windowsPaths = [
    ['\\\\demo', null],
    ['//demo/', null],
    ['//demo//share', null],
    ['///demo/share', null],
    ['//../share', null],
    ['//demo/.', null],
    ['//demo/../repo', null],
    ['//demo/share', '\\\\demo\\share\\'],
    ['//demo/share//dir/../repo', '\\\\demo\\share\\repo'],
    ['C:\\', 'C:\\'],
    [globalRoot, globalRoot],
    [deviceRoot, deviceRoot],
    ['//./GLOBALROOT/Device/HarddiskVolume3/demo', deviceRoot],
    ['//./GLOBALROOT/Device/HarddiskVolume3/demo/.', deviceRoot],
    ['//./GLOBALROOT/Device/HarddiskVolume3/demo/child/..', deviceRoot],
    ['\\\\.\\GNProjects\\repo', '\\\\.\\GNProjects\\repo'],
    ['//./GNProjects/dir/../repo', '\\\\.\\GNProjects\\repo'],
    ['\\\\.\\GNProjects\\', '\\\\.\\GNProjects\\'],
    ['\\\\.\\GNProjects\\.', '\\\\.\\GNProjects\\'],
    ['//./GNProjects/', '\\\\.\\GNProjects\\'],
    ['\\\\?\\GNProjects\\', '\\\\?\\GNProjects\\'],
    ['\\\\.\\GNProjects', null],
    ['\\\\.\\GLOBALROOT\\', null],
    ['\\\\.\\GLOBALROOT', null],
    ['\\\\.\\GLOBALROOT\\\\Device', null],
    ['\\\\.\\C:', null],
    ['//./d:', null],
    ['\\\\?\\C:', null],
    ['//?/Volume{01234567-89ab-cdef-0123-456789abcdef}', null],
    ['\\\\.\\C:\\', 'C:\\'],
    ['//./d:/', 'd:\\'],
    ['\\\\?\\C:\\', 'C:\\'],
    ['//?/C:/repo/..', 'C:\\'],
    ['//./UNC/server/share', '\\\\.\\UNC\\server\\share'],
    ['\\\\?\\UNC\\server\\share', '\\\\?\\UNC\\server\\share'],
    ['\\\\?\\\\C:\\', null],
    ['\\\\?\\\\C:\\repo', null],
    ['//.//d:/', null],
    ['//?//C:/repo/..', null],
    ['\\\\?\\C:repo', null],
    ['\\\\?\\UNC\\\\server\\share', null],
    ['C:repo', path.win32.resolve('C:repo')],
    ['\\\\server\\share\\repo\\..', '\\\\server\\share\\'],
  ] as const;
  it.each(
    windowsPaths.flatMap(([input, expected]) =>
      [false, true].map((watch) => ({ input, expected, watch })),
    ),
  )('checks Windows path $input (watch=$watch)', async ({ input, expected, watch }) => {
    const platform = process.platform;
    const { resolve } = path;
    const { opendir } = fs;
    const directory = await fs.stat(temp);
    const stat = vi.spyOn(fs, 'stat').mockResolvedValue(directory);
    const open = vi.spyOn(fs, 'opendir').mockImplementation(() => opendir(temp));
    try {
      if (platform !== 'win32') {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        vi.spyOn(path, 'resolve').mockImplementation((...args) =>
          args[0] === input || args[0] === expected
            ? path.win32.resolve(...args)
            : resolve(...args),
        );
      }
      if (expected === null) {
        await expectRefusal(input, 'Not a directory', watch);
        expect(git.hasGitDir).not.toHaveBeenCalled();
        expect(stat).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
      } else {
        const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
          throw new Error('stop at Git discovery');
        });
        const pending = analyzeOrWatchCommandWithRunnerIdentity(
          {} as AnalyzerRunnerIdentity,
          input,
          {
            ...options,
            watch,
          },
        );
        await expect(pending).rejects.toThrow('stop at Git discovery');
        expect(stat).toHaveBeenCalledWith(expected);
        expect(open).toHaveBeenCalledWith(expected);
        // Watch resolves its own Git root, stripping a device alias's trailing separator.
        expect(check).toHaveBeenCalledWith(watch ? path.win32.resolve(expected) : expected);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it.runIf(process.platform === 'win32').each(['\\missing\\..', '\\.', '/repo'])(
    'rejects %s in an extended Windows path before normalization',
    async (suffix) => {
      mkdirSync(path.join(temp, 'repo'));
      const target = path.toNamespacedPath(temp) + suffix;
      const stat = vi.spyOn(fs, 'stat');
      await expectRefusal(target, 'Cannot use /, . or .. in a Windows namespace path');
      expect(stat).not.toHaveBeenCalled();
      expect(readdirSync(temp)).toEqual(['repo']);
    },
  );

  it.runIf(process.platform === 'win32')('keeps ordinary and extended Windows roots', async () => {
    const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('stop at Git discovery');
    });
    const extended = path.toNamespacedPath(temp);
    const device = '\\\\.\\' + extended.slice(4);
    const relative = temp.slice(path.parse(temp).root.length);
    const volume = device.slice(0, -relative.length);
    const original = await fs.stat(temp);
    for (const alias of [extended, device]) {
      const actual = await fs.stat(alias);
      expect([actual.dev, actual.ino]).toEqual([original.dev, original.ino]);
    }
    for (const [input, expected] of [
      [`${temp}\\missing\\..`, temp],
      [extended, extended],
      [device, device],
      [device + '\\.', device],
      [device + '\\missing\\..', device],
      [volume + '..\\' + relative, device],
      ['//?/' + extended.slice(4) + '/missing/..', extended],
      ['//./' + extended.slice(4) + '/.', device],
    ]) {
      await expect(analyzeCommand(input, options)).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenLastCalledWith(expected);
    }
  });

  it.skipIf(process.platform === 'win32').each([
    ['link/..', 'actual'],
    ['link', 'link'],
    ['link/nested/..', 'link'],
    ['actual/../link', 'link'],
    ['parent-\uFFFD/child/..', 'parent-\uFFFD'],
  ])('resolves %s without changing a final directory symlink', async (input, expected) => {
    mkdirSync(path.join(temp, 'actual', 'child', 'nested'), { recursive: true });
    mkdirSync(path.join(temp, 'parent-\uFFFD', 'child'), { recursive: true });
    await fs.symlink('actual/child', path.join(temp, 'link'));
    const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
      throw new Error('stop at Git discovery');
    });
    const root = await fs.realpath(temp);
    await expect(analyzeCommand(`${root}/${input}`, options)).rejects.toThrow(
      'stop at Git discovery',
    );
    expect(check).toHaveBeenCalledWith(path.join(root, expected));
  });

  it.each([
    ['missing/repo', 'Path does not exist'],
    ['file.txt/child', 'Path does not exist'],
    ['file.txt', 'Not a directory'],
  ])('refuses %s without creating any files or directories', async (relative, problem) => {
    writeFileSync(path.join(temp, 'file.txt'), 'not a repository\n');
    await expectRefusal(path.join(temp, relative), problem);
    expect(readdirSync(temp)).toEqual(['file.txt']);
  });

  it('reports a missing watch path on stderr before Git discovery', async () => {
    await expectRefusal(path.join(temp, 'missing'), 'Path does not exist', true);
    expect(readdirSync(temp)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32').each([false, true])(
    'reports a trailing separator on a file as a non-directory (watch=%s)',
    async (watch) => {
      const file = path.join(temp, 'file.txt');
      writeFileSync(file, 'not a repository\n');
      await expectRefusal(file + '/', 'Not a directory', watch);
      expect(readdirSync(temp)).toEqual(['file.txt']);
    },
  );

  it('preserves a permission error from stat on any platform', async () => {
    const target = path.join(temp, 'repo');
    mkdirSync(target);
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EPERM' }),
    );
    await expectRefusal(target, 'Cannot access path (EPERM)');
    expect(readdirSync(temp, { recursive: true })).toEqual(['repo']);
  });

  it.skipIf(process.platform === 'win32')(
    'uses directory operations for POSIX permissions',
    async () => {
      const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
      vi.spyOn(fs, 'access').mockRejectedValue(denied);
      const check = vi.spyOn(git, 'hasGitDir').mockImplementation(() => {
        throw new Error('stop at Git discovery');
      });
      await expect(analyzeCommand(temp, options)).rejects.toThrow('stop at Git discovery');
      expect(check).toHaveBeenCalledWith(temp);
    },
  );

  it.skipIf(process.platform === 'win32')('preserves an opendir denial after stat', async () => {
    vi.spyOn(fs, 'opendir').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EACCES' }),
    );
    await expectRefusal(temp, 'Cannot access path (EACCES)');
    expect(readdirSync(temp)).toEqual([]);
  });

  // Root bypasses mode bits, and Windows has no POSIX modes.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    { denied: 'parent', mode: 0o000 },
    { denied: 'read', mode: 0o100 },
    { denied: 'traversal', mode: 0o400 },
  ])('rejects a directory with $denied access denied', async ({ denied, mode }) => {
    const parent = path.join(temp, 'parent');
    const target = path.join(parent, 'repo');
    mkdirSync(target, { recursive: true });
    const before = readdirSync(temp, { recursive: true });
    const locked = denied === 'parent' ? parent : target;
    chmodSync(locked, mode);
    try {
      await expectRefusal(target, 'Cannot access path (EACCES)');
    } finally {
      chmodSync(locked, 0o755);
    }
    // Includes the registry, external index and any context files under the target.
    expect(readdirSync(temp, { recursive: true })).toEqual(before);
  });
});

it.runIf(process.platform === 'linux').each([
  { target: 'literal U+FFFD', error: null },
  { target: 'invalid byte', error: 'not valid UTF-8' },
  { target: 'changed directory', error: 'Directory changed while resolving path' },
])('checks the final watch root before indexing ($target)', async ({ target, error }) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-watch-path-'));
  const originalExitCode = process.exitCode;
  try {
    const root = await fs.realpath(temp);
    const raw = Buffer.concat([Buffer.from(root + '/checkout-'), Buffer.from([0xff])]);
    const literal = path.join(root, 'checkout-\uFFFD');
    await fs.mkdir(Buffer.concat([raw, Buffer.from('/.git')]), { recursive: true });
    await fs.mkdir(path.join(literal, '.git'), { recursive: true });
    await fs.mkdir(path.join(root, 'physical', 'child'), { recursive: true });
    await fs.symlink('physical/child', path.join(root, 'jump'));
    await fs.symlink(
      target === 'invalid byte' ? raw : literal,
      path.join(root, 'physical', 'repo'),
    );
    if (target === 'changed directory') {
      // Simulate the link being retargeted between stat and realpath.
      vi.spyOn(fs, 'realpath').mockResolvedValueOnce(Buffer.from(root));
    }

    // Stop at the first repository probe even if a regression admits the wrong checkout.
    const probe = vi.spyOn(host, 'analysisMayEmbed').mockRejectedValue(new Error('stop probe'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.exitCode = undefined;
    await analyzeOrWatchCommandWithRunnerIdentity(
      {} as AnalyzerRunnerIdentity,
      root + '/jump/../repo',
      { watch: true },
    );

    if (error === null) {
      expect(probe).toHaveBeenCalledWith(literal, expect.anything());
    } else {
      expect(probe).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(error));
    }
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
    await fs.rm(temp, { recursive: true, force: true });
  }
});
