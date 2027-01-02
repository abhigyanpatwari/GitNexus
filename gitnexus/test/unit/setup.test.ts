import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'node:fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { packageVersion } from '../../src/core/package-version.js';

const PKG_VERSION = packageVersion();
const MCP_PINNED_REF = `gitnexus@${PKG_VERSION}`;

/** Flatten the spied console.log calls into one searchable string. */
const logLines = () =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => call.join(' '))
    .join('\n');

function succeedExecFile(...args: unknown[]) {
  const callback = args.at(-1);
  if (typeof callback === 'function') {
    callback(null, '', '');
  }
}

const execFileMock = vi.fn(succeedExecFile);

// By default, execFileSync throws (simulating `which gitnexus` not found)
// so getMcpEntry() falls back to the npx path.
const execFileSyncMock = vi.fn((): string => {
  throw new Error('not found');
});

vi.mock('child_process', () => ({
  execFile: execFileMock,
  execFileSync: execFileSyncMock,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
  };
});

describe('setupClaudeCode', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let platformDescriptor: PropertyDescriptor | undefined;

  const setPlatform = (value: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', {
      value,
      configurable: true,
    });
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    execFileMock.mockReset().mockImplementation(succeedExecFile);

    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-claude-setup-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // Only create ~/.claude — no other editor directories so their
    // setup functions skip and don't pollute assertions.
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });

    platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();

    if (platformDescriptor) {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }

    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('writes win32 MCP entry with cmd wrapper', async () => {
    setPlatform('win32');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'cmd',
      args: ['/c', 'npx', '-y', MCP_PINNED_REF, 'mcp'],
    });
  });

  it('writes non-win32 MCP entry with npx directly', async () => {
    setPlatform('darwin');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'npx',
      args: ['-y', MCP_PINNED_REF, 'mcp'],
    });
  });

  it('skips when ~/.claude directory does not exist', async () => {
    await fs.rm(path.join(tempHome, '.claude'), { recursive: true, force: true });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    await expect(fs.access(path.join(tempHome, '.claude.json'))).rejects.toThrow();
  });

  describe('with CLAUDE_CONFIG_DIR set', () => {
    let configDir: string;

    beforeEach(async () => {
      // Claude Code reads only the relocated root, so the HOME defaults must
      // not exist for these cases: anything written there would be invisible.
      await fs.rm(path.join(tempHome, '.claude'), { recursive: true, force: true });
      configDir = path.join(tempHome, 'relocated', 'claude');
      await fs.mkdir(configDir, { recursive: true });
      process.env.CLAUDE_CONFIG_DIR = configDir;
    });

    afterEach(() => {
      // vitest.config.ts pins it to '' so a developer shell's value never leaks in.
      process.env.CLAUDE_CONFIG_DIR = '';
    });

    it('writes the MCP entry to $CLAUDE_CONFIG_DIR/.claude.json, not ~/.claude.json', async () => {
      setPlatform('linux');

      const { setupCommand } = await import('../../src/cli/setup.js');
      await setupCommand();

      const config = JSON.parse(await fs.readFile(path.join(configDir, '.claude.json'), 'utf-8'));
      expect(config.mcpServers.gitnexus).toEqual({
        command: 'npx',
        args: ['-y', MCP_PINNED_REF, 'mcp'],
      });
      await expect(fs.access(path.join(tempHome, '.claude.json'))).rejects.toThrow();
      await expect(fs.access(path.join(tempHome, '.claude'))).rejects.toThrow();
    });

    it('installs skills and hooks under $CLAUDE_CONFIG_DIR', async () => {
      setPlatform('linux');

      const { setupCommand } = await import('../../src/cli/setup.js');
      await setupCommand();

      const skills = await fs.readdir(path.join(configDir, 'skills'));
      expect(skills.length).toBeGreaterThan(0);
      await expect(
        fs.access(path.join(configDir, 'hooks', 'gitnexus', 'gitnexus-hook.cjs')),
      ).resolves.toBeUndefined();
      const settings = JSON.parse(
        await fs.readFile(path.join(configDir, 'settings.json'), 'utf-8'),
      );
      expect(JSON.stringify(settings.hooks.PreToolUse)).toContain(
        path.join(configDir, 'hooks', 'gitnexus').replace(/\\/g, '/'),
      );
      expect(logLines()).toContain(path.join(configDir, 'skills'));
    });

    it('skips Claude Code when $CLAUDE_CONFIG_DIR does not exist, even if ~/.claude does', async () => {
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });

      const { setupCommand } = await import('../../src/cli/setup.js');
      await setupCommand();

      await expect(fs.access(path.join(configDir, '.claude.json'))).rejects.toThrow();
      await expect(fs.access(path.join(tempHome, '.claude.json'))).rejects.toThrow();
      expect(await fs.readdir(path.join(tempHome, '.claude'))).toEqual([]);
    });
  });

  it('preserves existing keys in ~/.claude.json', async () => {
    setPlatform('linux');

    await fs.writeFile(
      path.join(tempHome, '.claude.json'),
      JSON.stringify({ existingKey: 'keep-me', mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.existingKey).toBe('keep-me');
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
  });

  it('keeps existing Claude and Cursor HTTP MCP entries while installing skills', async () => {
    const claudePath = path.join(tempHome, '.claude.json');
    const cursorDir = path.join(tempHome, '.cursor');
    const cursorPath = path.join(cursorDir, 'mcp.json');
    await fs.mkdir(cursorDir, { recursive: true });
    const claudeRaw = `{
  // Shared GitNexus server
  "mcpServers": {
    "gitnexus": { "type": "http", "url": "http://127.0.0.1:4748/mcp", "headers": { "Authorization": "Bearer $GITNEXUS_TOKEN" } }
  }
}`;
    const cursorRaw = JSON.stringify({
      mcpServers: {
        gitnexus: {
          url: 'http://127.0.0.1:4748/mcp',
          headers: { Authorization: 'Bearer $GITNEXUS_TOKEN' },
        },
      },
    });
    await fs.writeFile(claudePath, claudeRaw, 'utf-8');
    await fs.writeFile(cursorPath, cursorRaw, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand({ codingAgent: ['claude', 'cursor'] });

    expect(await fs.readFile(claudePath, 'utf-8')).toBe(claudeRaw);
    expect(await fs.readFile(cursorPath, 'utf-8')).toBe(cursorRaw);
    expect(logLines()).toContain('Claude Code (existing HTTP MCP entry kept)');
    expect(logLines()).toContain('Cursor (existing HTTP MCP entry kept)');
    expect(
      await fs.stat(path.join(tempHome, '.claude', 'skills', 'gitnexus-guide', 'SKILL.md')),
    ).toBeDefined();
  });

  it('handles missing ~/.claude.json (creates fresh)', async () => {
    setPlatform('linux');

    // Ensure no pre-existing file
    await fs.rm(path.join(tempHome, '.claude.json'), { force: true });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toBeDefined();
  });

  it('handles corrupt JSON gracefully', async () => {
    setPlatform('linux');

    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(path.join(tempHome, '.claude.json'), corrupt, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    // mergeJsoncFile leaves corrupt files untouched (safer than overwriting)
    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    expect(raw).toBe(corrupt);
  });

  const createWslInstallation = async (name: string, binary: Buffer) => {
    const prefix = path.join(tempHome, name);
    const launcher = path.join(prefix, 'gitnexus');

    const cliDir = path.join(prefix, 'node_modules', 'gitnexus', 'dist', 'cli');

    const nativeDir = path.join(
      prefix,
      'node_modules',
      'gitnexus',
      'node_modules',
      '@ladybugdb',
      'core',
    );

    await fs.mkdir(cliDir, { recursive: true });
    await fs.mkdir(nativeDir, { recursive: true });

    await fs.writeFile(
      launcher,
      '#!/bin/sh\nbasedir=$(dirname "$0")\n' +
        'exec node "$basedir/node_modules/gitnexus/dist/cli/index.js" "$@"\n',
      { mode: 0o755 },
    );

    await fs.writeFile(path.join(cliDir, 'index.js'), '');

    await fs.writeFile(
      path.join(nativeDir, 'package.json'),
      JSON.stringify({
        name: '@ladybugdb/core',
        main: 'index.js',
      }),
    );

    await fs.writeFile(path.join(nativeDir, 'index.js'), '');
    await fs.writeFile(path.join(nativeDir, 'lbugjs.node'), binary);

    return launcher;
  };

  const windowsHeader = () => {
    const peBinary = Buffer.alloc(128);
    peBinary.write('MZ', 0, 'ascii');
    peBinary.writeUInt32LE(64, 60);
    peBinary.write('PE\0\0', 64, 'ascii');
    return peBinary;
  };

  const failCodexRegistration = (...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') callback(new Error('codex unavailable'));
  };

  it.each([
    ['# Example: [mcp_servers.gitnexus]\n[ui]\npreferences = []\n', true],
    ['[mcp_servers.gitnexus]\nstartup_timeout_sec = 30\n', false],
    ['[mcp_servers."gitnexus"]\nstartup_timeout_sec = 30\n', false],
    ['mcp_servers = { other = { command = "mine" } }\n', false],
  ] as const)(
    'preserves valid TOML when Codex registration falls back for %j',
    async (raw, canAdd) => {
      setPlatform('linux');
      const codexDir = path.join(tempHome, 'codex-config');
      vi.stubEnv('CODEX_HOME', codexDir);
      await fs.mkdir(codexDir);
      const config = path.join(codexDir, 'config.toml');
      await fs.writeFile(config, raw);
      execFileMock.mockImplementationOnce(failCodexRegistration);
      const priorExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'codex' });
        const saved = await fs.readFile(config, 'utf8');
        if (canAdd) {
          const { parse } = await import('smol-toml');
          expect(parse(saved).mcp_servers).toEqual({
            gitnexus: { command: 'npx', args: ['-y', MCP_PINNED_REF, 'mcp'] },
          });
          expect(saved.startsWith(raw)).toBe(true);
          expect(process.exitCode).toBeUndefined();
        } else {
          expect(saved).toBe(raw);
          expect(process.exitCode).toBe(1);
          expect(logLines()).toContain('Set command to "npx"');
          expect(logLines()).not.toContain('MCP is ready!');
        }
      } finally {
        process.exitCode = priorExitCode;
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([false, true])(
    'skips a Windows-native npm launcher under WSL (only Windows: %s)',
    async (onlyWindows) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      vi.stubEnv('WSL_INTEROP', undefined);
      const originalExitCode = process.exitCode;
      process.exitCode = undefined;

      try {
        const elfBinary = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

        const windowsBin = await createWslInstallation('windows-npm', windowsHeader());

        const linuxBin = await createWslInstallation('linux-npm', elfBinary);

        // A minimal WSL PATH can contain GitNexus without the optional which utility.
        const ignored = path.join(tempHome, 'not-a-launcher');
        await fs.mkdir(ignored);
        // The Windows test host does not enforce POSIX execute bits.
        if (path.sep === '/') {
          await fs.writeFile(path.join(ignored, 'gitnexus'), '', { mode: 0o644 });
        }
        const directory = path.join(tempHome, 'directory-shadow');
        await fs.mkdir(path.join(directory, 'gitnexus'), { recursive: true });
        const searchPath = [ignored, directory, path.dirname(windowsBin)];
        if (!onlyWindows) searchPath.push(path.dirname(linuxBin));
        vi.stubEnv('PATH', searchPath.join(path.delimiter));

        const { setupCommand } = await import('../../src/cli/setup.js');

        const configPath = path.join(tempHome, '.claude.json');

        const originalConfig = JSON.stringify({
          mcpServers: {
            existing: {
              command: 'existing-command',
              args: [],
            },
          },
        });

        if (onlyWindows) {
          await fs.writeFile(configPath, originalConfig);
        }

        await setupCommand({ codingAgent: 'claude' });
        expect(process.exitCode).toBe(onlyWindows ? 1 : undefined);

        const opens = vi.mocked(fsSync.openSync).mock.calls;
        const windowsInputs = opens.filter(
          ([file]) =>
            typeof file === 'string' &&
            file.includes('windows-npm') &&
            (file.endsWith(path.sep + 'gitnexus') || file.endsWith(path.sep + 'lbugjs.node')),
        );
        const flags = fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK;
        expect(windowsInputs.map(([, openFlags]) => openFlags)).toEqual([flags, flags]);
        expect(fsSync.fstatSync).toHaveBeenCalledTimes(onlyWindows ? 2 : 4);

        if (onlyWindows) {
          expect(console.log).toHaveBeenCalledWith(
            expect.stringContaining('Claude Code: Only Windows-native GitNexus installations'),
          );

          expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('MCP is ready!'));
        }

        expect(execFileSyncMock).not.toHaveBeenCalled();

        const raw = await fs.readFile(configPath, 'utf-8');

        if (onlyWindows) {
          expect(raw).toBe(originalConfig);
        } else {
          const config = JSON.parse(raw);

          expect(config.mcpServers.gitnexus).toEqual({
            command: linuxBin,
            args: ['mcp'],
          });
        }
      } finally {
        process.exitCode = originalExitCode;
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(path.sep !== '/').each([true, false])(
    'uses the invoked npm shim directory for its native addon (Windows addon: %s)',
    async (windowsAtInvocation) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const linux = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
        const windows = windowsHeader();
        const invoked = await createWslInstallation(
          'invoked',
          windowsAtInvocation ? windows : linux,
        );
        const original = await createWslInstallation(
          'original',
          windowsAtInvocation ? linux : windows,
        );
        await fs.unlink(invoked);
        await fs.symlink(original, invoked);
        vi.stubEnv('PATH', path.dirname(invoked));

        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'claude' });

        expect(process.exitCode).toBe(windowsAtInvocation ? 1 : undefined);
        if (windowsAtInvocation) {
          expect(logLines()).toContain('Only Windows-native GitNexus installations');
        } else {
          const config = JSON.parse(await fs.readFile(path.join(tempHome, '.claude.json'), 'utf8'));
          expect(config.mcpServers.gitnexus.command).toBe(invoked);
        }
      } finally {
        process.exitCode = oldExit;
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(path.sep !== '/').each([false, true])(
    'follows symlinks before parent segments in WSL PATH (physical Windows addon: %s)',
    async (physicalWindows) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
        const windows = windowsHeader();
        const physical = await createWslInstallation(
          'physical/bin',
          physicalWindows ? windows : elf,
        );
        await createWslInstallation('bin', physicalWindows ? elf : windows);
        const child = path.join(tempHome, 'physical', 'child');
        const link = path.join(tempHome, 'link');
        await fs.mkdir(child);
        await fs.symlink(child, link);
        vi.stubEnv('PATH', link + '/../bin');

        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'claude' });

        expect(process.exitCode).toBe(physicalWindows ? 1 : undefined);
        if (physicalWindows) {
          expect(logLines()).toContain('Only Windows-native GitNexus installations');
          expect(logLines()).not.toContain('MCP is ready!');
        } else {
          const config = JSON.parse(await fs.readFile(path.join(tempHome, '.claude.json'), 'utf8'));
          // Realpath both sides: the temp home may sit under a symlinked
          // directory (macOS /var -> /private/var).
          expect(await fs.realpath(config.mcpServers.gitnexus.command)).toBe(
            await fs.realpath(physical),
          );
        }
      } finally {
        process.exitCode = oldExit;
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(path.sep !== '/').each([false, true])(
    'preserves a stored WSL command with parent segments and reports ambiguity only across symlinks (symlink: %s)',
    async (crossesSymlink) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const linux = await createWslInstallation(
          'physical/bin',
          Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
        );
        const child = path.join(tempHome, 'physical', 'child');
        const link = path.join(tempHome, 'link');
        await fs.mkdir(child);
        await fs.symlink(child, link);
        const command = (crossesSymlink ? link : child) + '/../bin/gitnexus';
        vi.stubEnv('PATH', path.dirname(linux));
        execFileMock.mockImplementationOnce(failCodexRegistration);
        const codexDir = path.join(tempHome, 'saved-codex');
        vi.stubEnv('CODEX_HOME', codexDir);
        await fs.mkdir(codexDir);
        const file = path.join(codexDir, 'config.toml');
        const original = `[mcp_servers.gitnexus]
command = ${JSON.stringify(command)}
args = ["mcp"]
`;
        await fs.writeFile(file, original);

        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'codex' });

        expect(await fs.readFile(file, 'utf8')).toBe(original);
        expect(process.exitCode).toBe(crossesSymlink ? 1 : undefined);
        if (crossesSymlink) {
          expect(logLines()).toContain('can launch different installations');
          expect(logLines()).toContain(`Set command to ${JSON.stringify(linux)}`);
          expect(logLines()).not.toContain('MCP is ready!');
        }
      } finally {
        process.exitCode = oldExit;
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ['only Windows is installed', false, 'windows', true],
    ['Codex is unavailable and its stdio command is still Windows-native', true, 'windows', true],
    ['Codex saved a drive-qualified Windows path', true, 'windows-drive', true],
    ['Codex saved a Windows UNC path', true, 'windows-unc', true],
    ['the bare PATH command still finds the Windows npm shim', true, 'bare-windows', true],
    ['the bare PATH command finds the compatible Linux shim first', true, 'bare-linux', false],
    ['Codex is unavailable and its current stdio entry is compatible', true, 'linux', false],
    ['Codex is unavailable and needs a new entry', true, 'absent', false],
  ] as const)(
    'reports the actual WSL Codex setup outcome when %s',
    async (_case, hasLinux, previous, failed) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      const codexDir = path.join(tempHome, 'active-codex');
      vi.stubEnv('CODEX_HOME', codexDir);
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      try {
        await fs.mkdir(codexDir);
        const windows = await createWslInstallation('windows-npm', windowsHeader());
        const linux = hasLinux
          ? await createWslInstallation('linux-npm', Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
          : '';
        const launchers = previous === 'bare-linux' ? [linux, windows] : [windows, linux];
        vi.stubEnv(
          'PATH',
          launchers
            .filter(Boolean)
            .map((launcher) => path.dirname(launcher))
            .join(path.delimiter),
        );
        if (hasLinux) execFileMock.mockImplementationOnce(failCodexRegistration);
        const configPath = path.join(codexDir, 'config.toml');
        const command = {
          'bare-windows': 'gitnexus',
          'bare-linux': 'gitnexus',
          'windows-drive': 'C:\\Program Files\\GitNexus\\gitnexus.cmd',
          'windows-unc': '\\\\server\\tools\\gitnexus.cmd',
          linux,
          windows,
          absent: '',
        }[previous];
        const existing = `[mcp_servers.gitnexus]\ncommand = ${JSON.stringify(command)}\nargs = ["mcp"]\n`;
        if (previous !== 'absent') await fs.writeFile(configPath, existing);
        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'codex' });
        expect(process.exitCode).toBe(failed ? 1 : undefined);
        const saved = await fs.readFile(configPath, 'utf8');
        if (previous === 'absent') expect(saved).toContain('command = ' + JSON.stringify(linux));
        else expect(saved).toBe(existing);
        if (failed) {
          expect(logLines()).toContain('Windows-native GitNexus');
          expect(logLines()).not.toContain('MCP is ready!');
        } else {
          expect(logLines()).toContain('MCP is ready!');
        }
      } finally {
        process.exitCode = oldExit;
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(path.sep !== '/').each([1, 32])(
    'checks each WSL PATH candidate once up to match %s',
    async (position) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      try {
        const linux = await createWslInstallation(
          'linux-npm',
          Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
        );
        const entries = Array.from({ length: 64 }, (_, i) => path.join(tempHome, 'path-' + i));
        entries[position - 1] = path.dirname(linux);
        vi.stubEnv('PATH', entries.join(path.delimiter));
        const { setupCommand } = await import('../../src/cli/setup.js');
        const stat = vi.spyOn(fsSync, 'statSync');
        await setupCommand({ codingAgent: 'claude' });
        const candidates = new Set(entries.map((entry) => path.join(entry, 'gitnexus')));
        const checked = stat.mock.calls
          .map(([file]) => file)
          .filter((file) => typeof file === 'string' && candidates.has(file));
        expect(checked).toEqual(
          entries.slice(0, position).map((entry) => path.join(entry, 'gitnexus')),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(path.sep !== '/').each([
    ['absolute batch', false, true],
    ['bare batch', false, true],
    ['absolute batch', true, true],
    ['missing', false, true],
    ['missing', true, true],
    ['Linux .cmd', false, false],
  ] as const)(
    'handles a saved %s command when Codex is unavailable: %s',
    async (kind, unavailable, registers) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const linux = await createWslInstallation(
          'linux-npm',
          Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
        );
        const bin = path.dirname(linux);
        const batch = path.join(bin, 'gitnexus.cmd');
        await fs.writeFile(
          batch,
          kind === 'Linux .cmd' ? '#!/bin/sh\nexit 0\n' : '@ECHO off\r\nGOTO start\r\n:start\r\n',
          { mode: 0o755 },
        );
        const saved = {
          'bare batch': 'gitnexus.cmd',
          'absolute batch': batch,
          missing: path.join(bin, 'missing'),
          'Linux .cmd': batch,
        }[kind];
        const codexDir = path.join(tempHome, 'active-codex');
        vi.stubEnv('CODEX_HOME', codexDir);
        vi.stubEnv('PATH', bin);
        await fs.mkdir(codexDir);
        const file = path.join(codexDir, 'config.toml');
        const raw =
          '[mcp_servers.gitnexus]\ncommand = ' +
          JSON.stringify(saved) +
          '\nargs = ["mcp"]\nenv = { KEEP = "yes" }\n';
        await fs.writeFile(file, raw);
        if (unavailable) execFileMock.mockImplementationOnce(failCodexRegistration);
        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'codex' });
        if (registers) {
          expect(execFileMock).toHaveBeenCalledWith(
            'codex',
            ['mcp', 'add', 'gitnexus', '--', linux, 'mcp'],
            expect.any(Object),
            expect.any(Function),
          );
        } else {
          expect(execFileMock).not.toHaveBeenCalled();
        }
        if (unavailable) {
          expect(process.exitCode).toBe(1);
          expect(logLines()).toContain(linux);
          expect(logLines()).not.toContain('MCP is ready!');
        } else {
          expect(process.exitCode).toBeUndefined();
          expect(logLines()).toContain('MCP is ready!');
        }
        // The stub records registration. The TOML fallback preserves user-owned fields.
        expect(await fs.readFile(file, 'utf8')).toBe(raw);
      } finally {
        process.exitCode = oldExit;
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(path.sep !== '/').each([
    ['absolute', true],
    ['name', true],
    ['missing absolute', false],
    ['missing name', false],
  ] as const)(
    'checks a saved Codex stdio command under a Windows-only WSL PATH (%s)',
    async (reference, available) => {
      setPlatform('linux');
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        const windows = await createWslInstallation('windows-npm', windowsHeader());
        const linux = await createWslInstallation(
          'private-npm',
          Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
        );
        const directory = path.dirname(linux);
        const privateName = 'private-gitnexus';
        const pinned = path.join(directory, privateName);
        await fs.rename(linux, pinned);
        const search =
          reference === 'name' ? [path.dirname(windows), directory] : [path.dirname(windows)];
        vi.stubEnv('PATH', search.join(path.delimiter));
        const command = {
          absolute: pinned,
          name: privateName,
          'missing absolute': path.join(directory, 'missing'),
          'missing name': 'missing',
        }[reference];
        const codexDir = path.join(tempHome, 'active-codex');
        vi.stubEnv('CODEX_HOME', codexDir);
        await fs.mkdir(codexDir);
        const config = path.join(codexDir, 'config.toml');
        const saved = `[mcp_servers.gitnexus]\ncommand = ${JSON.stringify(command)}\nargs = ["mcp"]\nenv = { KEEP = "yes" }\n`;
        await fs.writeFile(config, saved);
        const stat = vi.spyOn(fsSync, 'statSync');

        const { setupCommand } = await import('../../src/cli/setup.js');
        await setupCommand({ codingAgent: 'codex' });

        expect(process.exitCode).toBe(available ? undefined : 1);
        expect(await fs.readFile(config, 'utf8')).toBe(saved);
        expect(execFileMock).not.toHaveBeenCalled();
        if (available) {
          expect(stat.mock.calls.map(([file]) => file)).not.toContain(windows);
          expect(logLines()).toContain('Codex (existing MCP entry kept)');
        } else {
          expect(logLines()).toContain('Only Windows-native GitNexus installations');
          expect(logLines()).not.toContain('MCP is ready!');
        }
      } finally {
        process.exitCode = previousExitCode;
        vi.unstubAllEnvs();
      }
    },
  );

  it('preserves HTTP MCP entries without local executable discovery under WSL', async () => {
    setPlatform('linux');
    vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
    vi.stubEnv('WSL_INTEROP', undefined);

    try {
      const launcher = await createWslInstallation('windows-npm', windowsHeader());
      vi.stubEnv('PATH', path.dirname(launcher));
      const stat = vi.spyOn(fsSync, 'statSync');
      const claudePath = path.join(tempHome, '.claude.json');
      const cursorDir = path.join(tempHome, '.cursor');
      const cursorPath = path.join(cursorDir, 'mcp.json');

      const originalConfig = JSON.stringify({
        mcpServers: {
          gitnexus: {
            type: 'http',
            url: 'http://localhost:4747/mcp',
          },
        },
      });

      await fs.mkdir(cursorDir, { recursive: true });
      await fs.writeFile(claudePath, originalConfig);
      await fs.writeFile(cursorPath, originalConfig);

      const { setupCommand } = await import('../../src/cli/setup.js');

      await setupCommand({
        codingAgent: ['claude', 'cursor'],
      });

      expect(await fs.readFile(claudePath, 'utf-8')).toBe(originalConfig);
      expect(await fs.readFile(cursorPath, 'utf-8')).toBe(originalConfig);

      expect(execFileSyncMock).not.toHaveBeenCalled();
      expect(stat.mock.calls.map(([file]) => file)).not.toContain(launcher);

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Claude Code (existing HTTP MCP entry kept)'),
      );

      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Cursor (existing HTTP MCP entry kept)'),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses global binary path when gitnexus is on PATH', async () => {
    setPlatform('darwin');
    execFileSyncMock.mockReturnValueOnce('/usr/local/bin/gitnexus\n');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: '/usr/local/bin/gitnexus',
      args: ['mcp'],
    });
  });

  it('falls back to npx when gitnexus is not on PATH', async () => {
    setPlatform('darwin');
    execFileSyncMock.mockImplementationOnce(() => {
      throw new Error('not found');
    });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'npx',
      args: ['-y', MCP_PINNED_REF, 'mcp'],
    });
  });

  it('picks .cmd wrapper from Windows where output (multiple lines)', async () => {
    setPlatform('win32');
    // `where gitnexus` on Windows returns the POSIX script first, then .cmd
    execFileSyncMock.mockReturnValueOnce(
      'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus\nC:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.cmd\n',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.cmd',
      args: ['mcp'],
    });
  });

  it('handles CRLF line endings from Windows where output', async () => {
    setPlatform('win32');
    // Windows `where` produces CRLF line endings
    execFileSyncMock.mockReturnValueOnce(
      'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus\r\nC:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.cmd\r\n',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.cmd',
      args: ['mcp'],
    });
  });

  it('picks .bat wrapper when .cmd is not present', async () => {
    setPlatform('win32');
    execFileSyncMock.mockReturnValueOnce(
      'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus\nC:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.bat\n',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.bat',
      args: ['mcp'],
    });
  });

  it('handles uppercase .CMD extension (case-insensitive match)', async () => {
    setPlatform('win32');
    execFileSyncMock.mockReturnValueOnce(
      'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus\nC:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.CMD\n',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.CMD',
      args: ['mcp'],
    });
  });

  it('installs only a package-entrypoint launcher and removes obsolete helper copies', async () => {
    setPlatform('linux');
    const destHooksDir = path.join(tempHome, '.claude', 'hooks', 'gitnexus');
    await fs.mkdir(destHooksDir, { recursive: true });
    for (const file of [
      'hook-lock.cjs',
      'hook-db-lock-probe.cjs',
      'win-rm-list-json.ps1',
      'resolve-analyze-cmd.cjs',
      'registry-query.cjs',
    ]) {
      await fs.writeFile(path.join(destHooksDir, file), 'obsolete copy');
    }
    await fs.writeFile(path.join(destHooksDir, 'user-note.txt'), 'keep me');
    await fs.writeFile(path.join(destHooksDir, 'claude-hook-runtime.cjs'), 'user-owned runtime');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect((await fs.readdir(destHooksDir)).sort()).toEqual([
      'claude-hook-runtime.cjs',
      'gitnexus-hook.cjs',
      'gitnexus-hook.json',
      'user-note.txt',
    ]);
    expect(await fs.readFile(path.join(destHooksDir, 'user-note.txt'), 'utf8')).toBe('keep me');
    expect(await fs.readFile(path.join(destHooksDir, 'claude-hook-runtime.cjs'), 'utf8')).toBe(
      'user-owned runtime',
    );
    const authoredLauncher = await fs.readFile(
      path.resolve(__dirname, '../../../gitnexus-claude-plugin/hooks/gitnexus-hook.js'),
      'utf8',
    );
    expect(
      await fs.readFile(path.resolve(__dirname, '../../dist/cli/claude-hook-launcher.cjs'), 'utf8'),
      'Run npm run build after editing the authored Claude launcher',
    ).toBe(authoredLauncher);
    expect(await fs.readFile(path.join(destHooksDir, 'gitnexus-hook.cjs'), 'utf8')).toBe(
      authoredLauncher,
    );
    expect(
      JSON.parse(await fs.readFile(path.join(destHooksDir, 'gitnexus-hook.json'), 'utf8')),
    ).toEqual({
      version: PKG_VERSION,
      cliPath: path.resolve(__dirname, '../../dist/cli/index.js'),
    });

    // Execute the installed launcher with no copied dependencies beside it.
    const { spawnSync } =
      await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const child = spawnSync(process.execPath, [path.join(destHooksDir, 'gitnexus-hook.cjs')], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: tempHome }),
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, GITNEXUS_DEBUG: 'true' },
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe('');
    expect(child.stderr).toBe('');
  });

  it('records errors and returns the failed REQUIRED helpers when copies fail', async () => {
    const { copyHookHelpers } = await import('../../src/cli/setup.js');
    const destDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-copy-helpers-'));
    const result = { configured: [] as string[], skipped: [] as string[], errors: [] as string[] };
    try {
      // A non-existent source dir makes every helper copy fail.
      const failedRequired = await copyHookHelpers(
        path.join(destDir, 'nope'),
        destDir,
        'Claude Code hooks',
        result,
      );
      expect(result.errors.length).toBe(7);
      expect(result.errors.some((e) => e.includes('resolve-analyze-cmd.cjs'))).toBe(true);
      expect(result.errors.some((e) => e.includes('registry-query.cjs'))).toBe(true);
      expect(result.errors.every((e) => e.startsWith('Claude Code hooks:'))).toBe(true);
      // Only the hard-required .cjs helpers gate registration; win-rm is best-effort.
      expect([...failedRequired].sort()).toEqual([
        'git-mutation-command.cjs',
        'hook-db-lock-probe.cjs',
        'hook-lock.cjs',
        'registry-query.cjs',
        'resolve-analyze-cmd.cjs',
        'search-command-pattern.cjs',
      ]);
      expect(failedRequired).not.toContain('win-rm-list-json.ps1');
    } finally {
      await fs.rm(destDir, { recursive: true, force: true });
    }
  });

  it('treats win-rm-list-json.ps1 as best-effort (no required failure when only it is missing)', async () => {
    const { copyHookHelpers } = await import('../../src/cli/setup.js');
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-helpers-src-'));
    const destDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-helpers-dest-'));
    const result = { configured: [] as string[], skipped: [] as string[], errors: [] as string[] };
    try {
      // Provide all hard-required .cjs helpers; omit win-rm-list-json.ps1.
      for (const h of [
        'hook-lock.cjs',
        'hook-db-lock-probe.cjs',
        'resolve-analyze-cmd.cjs',
        'registry-query.cjs',
        'git-mutation-command.cjs',
        'search-command-pattern.cjs',
      ]) {
        await fs.writeFile(path.join(srcDir, h), '// stub\n', 'utf-8');
      }
      const failedRequired = await copyHookHelpers(srcDir, destDir, 'Claude Code hooks', result);
      expect(failedRequired).toEqual([]);
      // The best-effort helper still records a (non-gating) error.
      expect(result.errors.some((e) => e.includes('win-rm-list-json.ps1'))).toBe(true);
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true });
      await fs.rm(destDir, { recursive: true, force: true });
    }
  });

  it.each(['entrypoint', 'launcher'])(
    'does not register the Claude hook when its %s is unavailable',
    async (unavailable) => {
      setPlatform('linux');
      const entrypoint = path.resolve(__dirname, '../../hooks/claude/gitnexus-hook.cjs');
      const launcher = path.join(tempHome, '.claude', 'hooks', 'gitnexus', 'gitnexus-hook.cjs');
      if (unavailable === 'entrypoint') {
        const realAccess = fs.access.bind(fs);
        vi.spyOn(fs, 'access').mockImplementation(async (file, ...rest) => {
          if (String(file) === entrypoint) throw new Error('missing entrypoint');
          return realAccess(file, ...rest);
        });
      } else {
        const realOpen = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(async (file, ...rest) => {
          if (String(file).startsWith(`${launcher}.tmp.`)) throw new Error('cannot stage launcher');
          return realOpen(file, ...rest);
        });
      }

      const { setupCommand } = await import('../../src/cli/setup.js');
      await setupCommand();

      // Registration must have been skipped — settings.json must not reference the hook.
      const settingsPath = path.join(tempHome, '.claude', 'settings.json');
      let registered = false;
      try {
        registered = (await fs.readFile(settingsPath, 'utf-8')).includes('gitnexus-hook.cjs');
      } catch {
        registered = false;
      }
      expect(registered).toBe(false);
    },
  );

  it('falls back to npx on Windows when no .cmd/.bat wrapper is found', async () => {
    setPlatform('win32');
    // Edge case: where returns only a non-spawnable shim (no .cmd wrapper)
    execFileSyncMock.mockReturnValueOnce('C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus\n');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'cmd',
      args: ['/c', 'npx', '-y', MCP_PINNED_REF, 'mcp'],
    });
  });

  it('falls back to npx on Windows when where returns only a .ps1 path', async () => {
    setPlatform('win32');
    execFileSyncMock.mockReturnValueOnce('C:\\Users\\dev\\AppData\\Roaming\\npm\\gitnexus.ps1\n');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const raw = await fs.readFile(path.join(tempHome, '.claude.json'), 'utf-8');
    const config = JSON.parse(raw);

    expect(config.mcpServers.gitnexus).toEqual({
      command: 'cmd',
      args: ['/c', 'npx', '-y', MCP_PINNED_REF, 'mcp'],
    });
  });

  // The hook `command` string is shell-evaluated by the editor. On POSIX the
  // installed path lives under $HOME, which can legitimately contain spaces and
  // (adversarially) shell metacharacters; the command must neutralize them.
  it('single-quotes the POSIX hook command so the path cannot word-split or expand', async () => {
    setPlatform('linux');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const settings = JSON.parse(
      await fs.readFile(path.join(tempHome, '.claude', 'settings.json'), 'utf-8'),
    );
    const cmd: string = settings.hooks.PreToolUse[0].hooks[0].command;
    // setup.ts forward-slash-normalizes the hook path (`.replace(/\\/g, '/')`)
    // before quoting, so normalize the expected path the same way — otherwise
    // path.join emits backslashes on the Windows runner and this mismatches.
    const hookPath = path
      .join(tempHome, '.claude', 'hooks', 'gitnexus', 'gitnexus-hook.cjs')
      .replace(/\\/g, '/');
    // Single-quoted, not double-quoted, and the path is the literal inside quotes.
    expect(cmd).toBe(`node '${hookPath}'`);
    expect(cmd.startsWith("node '")).toBe(true);
    expect(cmd).not.toMatch(/^node "/);
  });
});

describe('setupCodeBuddy', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  const recommendedPath = () => path.join(tempHome, '.codebuddy', '.mcp.json');
  const deprecatedPath = () => path.join(tempHome, '.codebuddy', 'mcp.json');
  const legacyPath = () => path.join(tempHome, '.codebuddy.json');

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-codebuddy-setup-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // Only create ~/.codebuddy — no other editor directories so their
    // setup functions skip and don't pollute assertions.
    await fs.mkdir(path.join(tempHome, '.codebuddy'), { recursive: true });

    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('creates the recommended ~/.codebuddy/.mcp.json when no config exists', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(recommendedPath(), 'utf-8'));
    // Entry shape (binary vs npx vs cmd-wrapper) is covered by the Claude
    // suite; here we only care that it landed in the recommended file.
    expect(config.mcpServers.gitnexus).toBeDefined();
    await expect(fs.access(deprecatedPath())).rejects.toThrow();
  });

  it('writes into an existing deprecated ~/.codebuddy/mcp.json instead of shadowing it', async () => {
    // CodeBuddy reads only the FIRST existing file in its priority chain
    // (.mcp.json > mcp.json > ~/.codebuddy.json). Creating .mcp.json above a
    // populated mcp.json would make the user's other servers disappear.
    await fs.writeFile(
      deprecatedPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(deprecatedPath(), 'utf-8'));
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
    await expect(fs.access(recommendedPath())).rejects.toThrow();
  });

  it('writes into a legacy ~/.codebuddy.json when it is the only config file (dir present)', async () => {
    await fs.writeFile(
      legacyPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(legacyPath(), 'utf-8'));
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
    await expect(fs.access(recommendedPath())).rejects.toThrow();
  });

  it('prefers the recommended file over deprecated ones when both exist', async () => {
    await fs.writeFile(recommendedPath(), JSON.stringify({ mcpServers: {} }), 'utf-8');
    await fs.writeFile(
      deprecatedPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const recommended = JSON.parse(await fs.readFile(recommendedPath(), 'utf-8'));
    expect(recommended.mcpServers.gitnexus).toBeDefined();
    const deprecated = JSON.parse(await fs.readFile(deprecatedPath(), 'utf-8'));
    expect(deprecated.mcpServers.gitnexus).toBeUndefined();
  });

  it('configures via a legacy ~/.codebuddy.json even when ~/.codebuddy/ is absent', async () => {
    await fs.rm(path.join(tempHome, '.codebuddy'), { recursive: true, force: true });
    await fs.writeFile(
      legacyPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(legacyPath(), 'utf-8'));
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
    // MCP-only shape: neither the recommended file nor the directory (and thus
    // no skills tree) may be manufactured.
    await expect(fs.access(path.join(tempHome, '.codebuddy'))).rejects.toThrow();
  });

  it('stays "not installed" when the only trace is a 0-byte legacy file (no dir manufactured)', async () => {
    await fs.rm(path.join(tempHome, '.codebuddy'), { recursive: true, force: true });
    await fs.writeFile(legacyPath(), '', 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect(await fs.readFile(legacyPath(), 'utf-8')).toBe('');
    await expect(fs.access(path.join(tempHome, '.codebuddy'))).rejects.toThrow();
  });

  it('skips a 0-byte recommended file so it cannot shadow a populated deprecated one', async () => {
    await fs.writeFile(recommendedPath(), '', 'utf-8');
    await fs.writeFile(
      deprecatedPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const deprecated = JSON.parse(await fs.readFile(deprecatedPath(), 'utf-8'));
    expect(deprecated.mcpServers.other).toEqual({ command: 'foo' });
    expect(deprecated.mcpServers.gitnexus).toBeDefined();
    // The empty recommended file is left exactly as it was.
    expect(await fs.readFile(recommendedPath(), 'utf-8')).toBe('');
  });

  it('skips a directory-shaped candidate and writes the next chain file', async () => {
    await fs.mkdir(deprecatedPath(), { recursive: true });
    await fs.writeFile(
      legacyPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const legacy = JSON.parse(await fs.readFile(legacyPath(), 'utf-8'));
    expect(legacy.mcpServers.other).toEqual({ command: 'foo' });
    expect(legacy.mcpServers.gitnexus).toBeDefined();
    // The directory is untouched and the recommended file was not created
    // above the chain (only chain-resolution decided the destination).
    expect((await fs.stat(deprecatedPath())).isDirectory()).toBe(true);
    await expect(fs.access(recommendedPath())).rejects.toThrow();
  });

  it('reports a corrupt deprecated file without creating the recommended file above it', async () => {
    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(deprecatedPath(), corrupt, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect(await fs.readFile(deprecatedPath(), 'utf-8')).toBe(corrupt);
    // Creating .mcp.json above the corrupt file would shadow it once fixed.
    await expect(fs.access(recommendedPath())).rejects.toThrow();
  });

  it('skips when ~/.codebuddy directory does not exist', async () => {
    await fs.rm(path.join(tempHome, '.codebuddy'), { recursive: true, force: true });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    await expect(fs.access(recommendedPath())).rejects.toThrow();
    await expect(fs.access(legacyPath())).rejects.toThrow();
  });

  it('leaves a corrupt config untouched', async () => {
    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(recommendedPath(), corrupt, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect(await fs.readFile(recommendedPath(), 'utf-8')).toBe(corrupt);
  });
});

describe('setupQoder', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  const configPath = () => path.join(tempHome, '.qoder.json');

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-qoder-setup-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // Only create ~/.qoder — no other editor directories so their
    // setup functions skip and don't pollute assertions.
    await fs.mkdir(path.join(tempHome, '.qoder'), { recursive: true });

    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('writes the MCP entry to ~/.qoder.json', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(configPath(), 'utf-8'));
    // Entry shape is covered by the Claude suite; assert placement only.
    expect(config.mcpServers.gitnexus).toBeDefined();
  });

  it('preserves existing keys in ~/.qoder.json', async () => {
    await fs.writeFile(
      configPath(),
      JSON.stringify({ existingKey: 'keep-me', mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(configPath(), 'utf-8'));
    expect(config.existingKey).toBe('keep-me');
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
  });

  it('configures via ~/.qoder.json even when ~/.qoder/ is absent', async () => {
    await fs.rm(path.join(tempHome, '.qoder'), { recursive: true, force: true });
    await fs.writeFile(
      configPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(configPath(), 'utf-8'));
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
    await expect(fs.access(path.join(tempHome, '.qoder'))).rejects.toThrow();
  });

  it('skips when ~/.qoder directory does not exist', async () => {
    await fs.rm(path.join(tempHome, '.qoder'), { recursive: true, force: true });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    await expect(fs.access(configPath())).rejects.toThrow();
  });

  it('leaves a corrupt ~/.qoder.json untouched', async () => {
    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(configPath(), corrupt, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect(await fs.readFile(configPath(), 'utf-8')).toBe(corrupt);
  });
});

describe('setupDroid (Factory)', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  const configPath = () => path.join(tempHome, '.factory', 'mcp.json');

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-droid-setup-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // Only create ~/.factory so other editors skip and don't pollute assertions.
    await fs.mkdir(path.join(tempHome, '.factory'), { recursive: true });

    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Assigning undefined would set the string "undefined"; delete instead.
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('writes the MCP entry to ~/.factory/mcp.json under mcpServers', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(configPath(), 'utf-8'));
    expect(config.mcpServers.gitnexus).toBeDefined();
  });

  it('preserves existing servers in ~/.factory/mcp.json', async () => {
    await fs.writeFile(
      configPath(),
      JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const config = JSON.parse(await fs.readFile(configPath(), 'utf-8'));
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.mcpServers.gitnexus).toBeDefined();
  });

  it('skips when ~/.factory directory does not exist', async () => {
    await fs.rm(path.join(tempHome, '.factory'), { recursive: true, force: true });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    await expect(fs.access(configPath())).rejects.toThrow();
  });

  it('leaves a corrupt ~/.factory/mcp.json untouched', async () => {
    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(configPath(), corrupt, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect(await fs.readFile(configPath(), 'utf-8')).toBe(corrupt);
  });
});

describe('setupAtomCode', () => {
  let tempHome: string;
  let originalExitCode: typeof process.exitCode;

  const configPath = () => path.join(tempHome, '.atomcode', 'mcp.json');
  const runSetup = async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand({ codingAgent: 'atomcode' });
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    originalExitCode = process.exitCode;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-atomcode-setup-'));
    vi.stubEnv('HOME', tempHome);
    vi.stubEnv('USERPROFILE', tempHome);
    await fs.mkdir(path.join(tempHome, '.atomcode'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // An explicit selection that configures nothing sets exitCode 1.
    process.exitCode = originalExitCode;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('adds the MCP entry to ~/.atomcode/mcp.json, keeping comments and other servers', async () => {
    await fs.writeFile(
      configPath(),
      '{\n  // my servers\n  "mcpServers": { "other": { "command": "foo" } }\n}\n',
      'utf-8',
    );

    await runSetup();

    const raw = await fs.readFile(configPath(), 'utf-8');
    expect(raw).toContain('// my servers');
    const { mcpServers } = parseJsonc(raw);
    expect(mcpServers.other).toEqual({ command: 'foo' });
    expect(mcpServers.gitnexus.args).toContain('mcp');
  });

  it('installs the bundled skills to ~/.atomcode/skills', async () => {
    await runSetup();

    await expect(
      fs.access(path.join(tempHome, '.atomcode', 'skills', 'gitnexus-guide', 'SKILL.md')),
    ).resolves.toBeUndefined();
  });

  it('uses $ATOMCODE_HOME for the MCP entry and skills, not ~/.atomcode', async () => {
    const relocated = path.join(tempHome, 'relocated');
    await fs.mkdir(relocated);
    vi.stubEnv('ATOMCODE_HOME', relocated);

    await runSetup();

    const config = JSON.parse(await fs.readFile(path.join(relocated, 'mcp.json'), 'utf-8'));
    expect(config.mcpServers.gitnexus).toBeDefined();
    await expect(
      fs.access(path.join(relocated, 'skills', 'gitnexus-guide', 'SKILL.md')),
    ).resolves.toBeUndefined();
    expect(await fs.readdir(path.join(tempHome, '.atomcode'))).toEqual([]);
  });

  it('skips when the AtomCode home does not exist', async () => {
    await fs.rm(path.join(tempHome, '.atomcode'), { recursive: true });

    await runSetup();

    expect(logLines()).toContain('AtomCode (not installed)');
    await expect(fs.access(path.join(tempHome, '.atomcode'))).rejects.toThrow();
  });

  it('leaves a corrupt ~/.atomcode/mcp.json untouched', async () => {
    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(configPath(), corrupt, 'utf-8');

    await runSetup();

    expect(await fs.readFile(configPath(), 'utf-8')).toBe(corrupt);
    expect(logLines()).toContain('AtomCode: mcp.json is corrupt');
  });
});

describe('Codex hooks (installClaudeSchemaHooks)', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalCodexHome: string | undefined;

  const hooksJsonPath = () => path.join(tempHome, '.codex', 'hooks.json');

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-codex-hooks-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // Only create ~/.codex — no other editor directories so their
    // setup functions skip and don't pollute assertions.
    await fs.mkdir(path.join(tempHome, '.codex'), { recursive: true });

    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('registers PreToolUse + PostToolUse in ~/.codex/hooks.json and installs the adapter', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const hooks = JSON.parse(await fs.readFile(hooksJsonPath(), 'utf-8')).hooks;
    expect(hooks).toMatchObject({
      PreToolUse: [{ matcher: 'Grep|Glob|Bash' }],
      PostToolUse: [{ matcher: 'Bash' }],
    });
    for (const event of ['PreToolUse', 'PostToolUse']) {
      expect(hooks[event][0].hooks[0].command).toContain('gitnexus-hook');
    }
    await expect(
      fs.access(path.join(tempHome, '.codex', 'hooks', 'gitnexus', 'gitnexus-hook.cjs')),
    ).resolves.toBeUndefined();
  });

  it('installs hooks and skills for active CODEX_HOME without touching the default home', async () => {
    const activeHome = path.join(tempHome, 'active-codex');
    const defaultHooks = hooksJsonPath();
    await fs.rm(path.join(tempHome, '.codex'), { recursive: true, force: true });
    await fs.mkdir(activeHome);
    process.env.CODEX_HOME = activeHome;

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand({ codingAgent: 'codex' });

    const hooks = JSON.parse(await fs.readFile(path.join(activeHome, 'hooks.json'), 'utf-8')).hooks;
    expect(hooks.PreToolUse).toHaveLength(1);
    expect(hooks.PostToolUse).toHaveLength(1);
    await expect(
      fs.access(path.join(activeHome, 'hooks', 'gitnexus', 'gitnexus-hook.cjs')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tempHome, '.agents', 'skills', 'gitnexus-guide', 'SKILL.md')),
    ).resolves.toBeUndefined();
    await expect(fs.access(defaultHooks)).rejects.toThrow();
  });

  it('is idempotent — a second setup run adds no duplicate entries', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();
    await setupCommand();

    const hooks = JSON.parse(await fs.readFile(hooksJsonPath(), 'utf-8')).hooks;
    expect(hooks.PreToolUse).toHaveLength(1);
    expect(hooks.PostToolUse).toHaveLength(1);
  });

  it('preserves a user-owned hook already present in hooks.json', async () => {
    await fs.writeFile(
      hooksJsonPath(),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'my-own-hook' }] }],
        },
      }),
      'utf-8',
    );

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    const hooks = JSON.parse(await fs.readFile(hooksJsonPath(), 'utf-8')).hooks;
    const commands: string[] = hooks.PreToolUse.flatMap((e: { hooks: { command: string }[] }) =>
      e.hooks.map((h) => h.command),
    );
    expect(commands).toContain('my-own-hook');
    expect(commands.some((c: string) => c.includes('gitnexus-hook'))).toBe(true);
  });

  it('does not write hooks.json when ~/.codex is absent', async () => {
    await fs.rm(path.join(tempHome, '.codex'), { recursive: true, force: true });

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    await expect(fs.access(hooksJsonPath())).rejects.toThrow();
  });

  it('leaves a corrupt hooks.json untouched and reports it (fail closed)', async () => {
    const corrupt = '{ this is not valid json !!!';
    await fs.writeFile(hooksJsonPath(), corrupt, 'utf-8');

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    expect(await fs.readFile(hooksJsonPath(), 'utf-8')).toBe(corrupt);
    expect(logLines()).toContain('Codex hooks: hooks.json is corrupt');
  });
});

describe.each([
  { id: 'claude', directory: '.claude', settings: 'settings.json', label: 'Claude Code' },
  { id: 'codex', directory: '.codex', settings: 'hooks.json', label: 'Codex' },
] as const)('$label hook installation safety', ({ id, directory, settings, label }) => {
  let tempHome: string;
  let settingsPath: string;
  let hooksDir: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-hook-install-'));
    vi.stubEnv('HOME', tempHome);
    vi.stubEnv('USERPROFILE', tempHome);
    vi.stubEnv('CODEX_HOME', undefined);
    await fs.mkdir(path.join(tempHome, directory));
    settingsPath = path.join(tempHome, directory, settings);
    hooksDir = path.join(tempHome, directory, 'hooks', 'gitnexus');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('sets the fresh PreToolUse and PostToolUse timeouts to 150 seconds', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand({ codingAgent: id });

    const config = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    expect(config.hooks.PreToolUse[0].hooks[0].timeout).toBe(150);
    expect(config.hooks.PostToolUse[0].hooks[0].timeout).toBe(150);
    expect(logLines()).not.toContain('migrated timeout');
  });

  it('reports the 10-second migration and preserves other budgets and JSONC comments', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand({ codingAgent: id });
    const config = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    config.hooks.PreToolUse[0].hooks[0].timeout = 10;
    config.hooks.PostToolUse[0].hooks[0].timeout = 10;
    config.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'mine', timeout: 10 });
    config.hooks.PostToolUse[0].hooks.push({
      ...config.hooks.PostToolUse[0].hooks[0],
      timeout: 75,
    });
    const original = '// keep this comment\n' + JSON.stringify(config, null, 2);
    await fs.writeFile(settingsPath, original);
    vi.mocked(console.log).mockClear();

    await setupCommand({ codingAgent: id });

    const raw = await fs.readFile(settingsPath, 'utf8');
    expect(raw).toContain('// keep this comment');
    const { parse, applyEdits, modify } = await import('jsonc-parser');
    const updated = parse(raw);
    expect(updated.hooks.PreToolUse[0].hooks[0].timeout).toBe(150);
    expect(updated.hooks.PostToolUse[0].hooks[0].timeout).toBe(150);
    expect(updated.hooks.PreToolUse[0].hooks[1].timeout).toBe(10);
    expect(updated.hooks.PostToolUse[0].hooks[1].timeout).toBe(75);
    // Only the two timeout spans may change, including their surrounding whitespace.
    let restored = raw;
    for (const event of ['PreToolUse', 'PostToolUse']) {
      restored = applyEdits(
        restored,
        modify(restored, ['hooks', event, 0, 'hooks', 0, 'timeout'], 10, {}),
      );
    }
    expect(restored).toBe(original);
    expect(logLines()).toContain('migrated timeout 10s → 150s (including customized 10s values)');
  });

  it('does not migrate malformed JSONC even when the parser recovers both registered hooks', async () => {
    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand({ codingAgent: id });
    const config = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    config.hooks.PreToolUse[0].hooks[0].timeout = 10;
    config.hooks.PostToolUse[0].hooks[0].timeout = 10;
    const malformed = '// preserve me\n' + JSON.stringify(config, null, 2) + '\ninvalid';
    await fs.writeFile(settingsPath, malformed);
    vi.mocked(console.log).mockClear();

    await setupCommand({ codingAgent: id });

    expect(await fs.readFile(settingsPath, 'utf8')).toBe(malformed);
    expect(logLines()).toContain(`${label} hooks: ${settings} is corrupt`);
    expect(logLines()).not.toContain('migrated timeout');
    expect(logLines()).not.toContain(`${label} hooks (already configured)`);
  });

  it.each(['gitnexus-hook.json', 'gitnexus-hook.cjs'])(
    'preserves a working install when staging %s fails partway through writing',
    async (failedFile) => {
      const { setupCommand } = await import('../../src/cli/setup.js');
      await setupCommand({ codingAgent: id });
      const launcherPath = path.join(hooksDir, 'gitnexus-hook.cjs');
      const configPath = path.join(hooksDir, 'gitnexus-hook.json');
      const launcherBefore = await fs.readFile(launcherPath, 'utf8');
      const configBefore = await fs.readFile(configPath, 'utf8');
      const settingsBefore = await fs.readFile(settingsPath, 'utf8');
      const userFile = path.join(hooksDir, `${failedFile}.tmp.user-owned`);
      await fs.writeFile(userFile, 'keep me');
      const realOpen = fs.open.bind(fs);
      let interrupted = false;
      vi.spyOn(fs, 'open').mockImplementation(async (file, ...rest) => {
        const handle = await realOpen(file, ...rest);
        if (String(file).startsWith(path.join(hooksDir, `${failedFile}.tmp.`))) {
          const realWrite = handle.writeFile.bind(handle);
          vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
            await realWrite('partial bytes');
            interrupted = true;
            throw new Error('interrupted staging write');
          });
        }
        return handle;
      });
      vi.mocked(console.log).mockClear();

      await setupCommand({ codingAgent: id });

      expect(interrupted).toBe(true);
      expect(await fs.readFile(launcherPath, 'utf8')).toBe(launcherBefore);
      expect(await fs.readFile(configPath, 'utf8')).toBe(configBefore);
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(settingsBefore);
      expect(await fs.readFile(userFile, 'utf8')).toBe('keep me');
      expect((await fs.readdir(hooksDir)).sort()).toEqual(
        ['gitnexus-hook.cjs', 'gitnexus-hook.json', path.basename(userFile)].sort(),
      );
      expect(logLines()).toContain('skipping hook registration');
    },
  );
});

describe('setup — non-ENOENT read/stat failures are surfaced, not masked', () => {
  let tempHome: string;

  const errnoError = (code: string) =>
    Object.assign(new Error(`${code}: simulated failure`), { code });

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-enoent-narrow-'));
    vi.stubEnv('HOME', tempHome);
    vi.stubEnv('USERPROFILE', tempHome);
    vi.stubEnv('CODEX_HOME', undefined);

    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it('does not clobber an unreadable MCP config and still configures other editors', async () => {
    await fs.mkdir(path.join(tempHome, '.codebuddy'), { recursive: true });
    await fs.mkdir(path.join(tempHome, '.cursor'), { recursive: true });
    const codebuddyMcp = path.join(tempHome, '.codebuddy', '.mcp.json');
    const raw = JSON.stringify({ mcpServers: { mine: { command: 'mine' } } });
    await fs.writeFile(codebuddyMcp, raw, 'utf-8');

    // Readable-by-stat but unreadable-by-read (the reproduced clobber shape).
    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === codebuddyMcp) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    vi.mocked(fs.readFile).mockRestore();
    // The populated config survives byte-identical instead of becoming
    // a gitnexus-only document reported as success.
    expect(await fs.readFile(codebuddyMcp, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('CodeBuddy: EACCES');
    const cursorCfg = JSON.parse(
      await fs.readFile(path.join(tempHome, '.cursor', 'mcp.json'), 'utf-8'),
    );
    expect(cursorCfg.mcpServers.gitnexus).toBeDefined();
  });

  it('surfaces a chain-candidate stat failure instead of writing a lower-priority file', async () => {
    await fs.mkdir(path.join(tempHome, '.codebuddy'), { recursive: true });
    const legacy = path.join(tempHome, '.codebuddy.json');
    const raw = JSON.stringify({ mcpServers: { mine: { command: 'mine' } } });
    await fs.writeFile(legacy, raw, 'utf-8');
    const recommended = path.join(tempHome, '.codebuddy', '.mcp.json');

    const realStat = fs.stat;
    vi.spyOn(fs, 'stat').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === recommended) return Promise.reject(errnoError('EACCES'));
      return (realStat as any)(file, ...rest);
    }) as typeof fs.stat);

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    vi.mocked(fs.stat).mockRestore();
    expect(logLines()).toContain('CodeBuddy: EACCES');
    // Neither silently routed to the legacy file nor created the recommended one.
    expect(await fs.readFile(legacy, 'utf-8')).toBe(raw);
    await expect(fs.access(recommended)).rejects.toThrow();
  });

  it('does not rewrite an unreadable settings.json as hooks-only (fail closed)', async () => {
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });
    const settingsPath = path.join(tempHome, '.claude', 'settings.json');
    const raw = JSON.stringify({ mySetting: true, hooks: { PreToolUse: [] } });
    await fs.writeFile(settingsPath, raw, 'utf-8');

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === settingsPath) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    vi.mocked(fs.readFile).mockRestore();
    // The user's settings survive; the hook installer reports instead of
    // replacing the whole file with a hooks-only document.
    expect(await fs.readFile(settingsPath, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('Claude Code hooks: EACCES');
  });

  it('reports a Codex error instead of rewriting an unreadable config.toml', async () => {
    await fs.mkdir(path.join(tempHome, '.codex'), { recursive: true });
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    const raw = '[mcp_servers.other]\ncommand = "other"\n';
    await fs.writeFile(configPath, raw, 'utf-8');

    // Force the TOML fallback (default execFile mock succeeds → CLI path).
    execFileMock.mockImplementationOnce((...args: any[]) => {
      const callback = args.at(-1);
      if (typeof callback === 'function') callback(new Error('codex not found'), '', '');
    });

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === configPath) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    vi.mocked(fs.readFile).mockRestore();
    expect(await fs.readFile(configPath, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('Codex: EACCES');
  });

  it('does not rewrite an unreadable ~/.codex/hooks.json as hooks-only (fail closed)', async () => {
    await fs.mkdir(path.join(tempHome, '.codex'), { recursive: true });
    const hooksPath = path.join(tempHome, '.codex', 'hooks.json');
    const raw = JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'mine' }] }] },
    });
    await fs.writeFile(hooksPath, raw, 'utf-8');

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === hooksPath) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const { setupCommand } = await import('../../src/cli/setup.js');
    await setupCommand();

    vi.mocked(fs.readFile).mockRestore();
    // The user's hooks survive; the installer reports instead of replacing
    // the whole file with a gitnexus-only document.
    expect(await fs.readFile(hooksPath, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('Codex hooks: EACCES');
  });
});

describe('formatHookCommand (hook command escaping, #1945)', () => {
  let mod: typeof import('../../src/cli/setup.js');

  beforeEach(async () => {
    mod = await import('../../src/cli/setup.js');
  });

  it('single-quotes an ordinary POSIX path', () => {
    expect(mod.formatHookCommand('/home/dev/.claude/hooks/gitnexus/gitnexus-hook.cjs', false)).toBe(
      "node '/home/dev/.claude/hooks/gitnexus/gitnexus-hook.cjs'",
    );
  });

  it('neutralizes spaces in a POSIX path (no word-splitting)', () => {
    expect(mod.formatHookCommand('/home/a b/.claude/gitnexus-hook.cjs', false)).toBe(
      "node '/home/a b/.claude/gitnexus-hook.cjs'",
    );
  });

  it('neutralizes shell metacharacters in a POSIX path ($, backtick, ;)', () => {
    // Single-quoting means none of these can expand or run as a command.
    const evil = '/home/u$(id)/`whoami`/a;b/.claude/gitnexus-hook.cjs';
    expect(mod.formatHookCommand(evil, false)).toBe(`node '${evil}'`);
  });

  it("escapes a single quote in a POSIX path via the '\\'' idiom", () => {
    expect(mod.formatHookCommand("/home/o'brien/.claude/gitnexus-hook.cjs", false)).toBe(
      "node '/home/o'\\''brien/.claude/gitnexus-hook.cjs'",
    );
  });

  it('keeps the double-quoted form on Windows (metacharacters are illegal in filenames)', () => {
    expect(mod.formatHookCommand('C:/Users/dev/.claude/gitnexus-hook.cjs', true)).toBe(
      'node "C:/Users/dev/.claude/gitnexus-hook.cjs"',
    );
  });
});
