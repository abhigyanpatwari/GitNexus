import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupCommand } from '../../src/cli/setup.js';
import { uninstallCommand } from '../../src/cli/uninstall.js';

const { execFile, execFileSync } = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(() => {
    throw new Error('not found');
  }),
}));
vi.mock('child_process', () => ({ execFile, execFileSync }));
vi.mock('node:child_process', () => ({ execFile, execFileSync }));

const binary = process.platform === 'win32' ? 'reasonix.exe' : 'reasonix';
const sibling = { command: 'node', args: ['sibling.js'] };
const globalServer = { command: 'node', args: ['global-gitnexus.js', 'mcp'] };
const projectServer = { command: 'node', args: ['project-gitnexus.js', 'mcp'] };
const logOutput = () => vi.mocked(console.log).mock.calls.flat().join('\n');

type ReasonixOptions = { cwd: string; env: NodeJS.ProcessEnv };
type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;

function reasonixConfig(options: ReasonixOptions): string {
  // Model the project-over-user lookup that the isolation directory must avoid.
  for (let dir = options.cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const projectConfig = path.join(dir, '.mcp.json');
    if (existsSync(projectConfig)) return projectConfig;
    if (existsSync(path.join(dir, '.git'))) break;
  }
  const reasonixHome = options.env.REASONIX_HOME;
  if (!reasonixHome) throw new Error('The test did not set REASONIX_HOME');
  return path.join(reasonixHome, 'mcp.json');
}

describe('Reasonix through the setup and uninstall commands', () => {
  let root: string;
  let home: string;
  let userConfig: string;
  let projectConfig: string;
  let projectBytes: string;
  let reasonixAvailable: boolean;
  let exitCode: typeof process.exitCode;

  const reasonixCalls = () => execFile.mock.calls.filter(([command]) => command === binary);
  const reasonixArgs = () => reasonixCalls().map(([, args]) => args);
  const userServers = async () => JSON.parse(await fs.readFile(userConfig, 'utf8')).mcpServers;

  beforeEach(async () => {
    exitCode = process.exitCode;
    process.exitCode = undefined;
    reasonixAvailable = true;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reasonix-command-'));
    home = path.join(root, 'home');
    const reasonixHome = path.join(root, 'reasonix user');
    const project = path.join(root, 'project');
    const temp = path.join(project, 'tmp');
    userConfig = path.join(reasonixHome, 'mcp.json');
    projectConfig = path.join(project, '.mcp.json');
    projectBytes = JSON.stringify({ mcpServers: { gitnexus: projectServer } });

    for (const dir of [
      path.join(home, '.cursor'),
      path.join(home, '.claude'),
      reasonixHome,
      path.join(project, '.git'),
      temp,
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(userConfig, JSON.stringify({ mcpServers: { sibling } }));
    await fs.writeFile(projectConfig, projectBytes);

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'gitnexus'));
    vi.stubEnv('CODEX_HOME', path.join(home, '.codex'));
    vi.stubEnv('REASONIX_HOME', reasonixHome);
    vi.stubEnv('TMPDIR', temp);
    vi.stubEnv('TMP', temp);
    vi.stubEnv('TEMP', temp);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    execFile
      .mockReset()
      .mockImplementation(
        (command: string, args: string[], options: ReasonixOptions, done: ExecCallback) => {
          if (command !== binary || !reasonixAvailable) {
            done(Object.assign(new Error('not found'), { code: 'ENOENT' }), '', '');
            return;
          }
          const configFile = reasonixConfig(options);
          const config = JSON.parse(readFileSync(configFile, 'utf8'));
          const [group, action, server, ...rest] = args;
          expect(group).toBe('mcp');
          expect(server).toBe('gitnexus');
          if (action === 'get' && !config.mcpServers[server]) {
            const stderr = 'no MCP server named "gitnexus" in config\n';
            done(Object.assign(new Error('missing server'), { code: 1, stderr }), '', stderr);
            return;
          }
          if (action === 'add') {
            const [separator, executable, ...args] = rest;
            expect(separator).toBe('--');
            config.mcpServers[server] = { command: executable, args };
            writeFileSync(configFile, JSON.stringify(config));
          } else if (action === 'remove') {
            delete config.mcpServers[server];
            writeFileSync(configFile, JSON.stringify(config));
          } else {
            expect(action).toBe('get');
          }
          done(null, '', '');
        },
      );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = exitCode;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('never invokes Reasonix during default setup, even when it is available', async () => {
    const before = await fs.readFile(userConfig, 'utf8');
    await setupCommand();
    expect(reasonixCalls()).toHaveLength(0);
    await expect(fs.readFile(userConfig, 'utf8')).resolves.toBe(before);
    await expect(fs.access(path.join(home, '.cursor', 'mcp.json'))).resolves.toBeUndefined();
  });

  it('registers Reasonix only when explicitly selected and touches no other editor config', async () => {
    const editorFiles = await fs.readdir(home, { recursive: true });
    await setupCommand({ codingAgent: ['reasonix'] });

    const launcher = [
      process.execPath,
      expect.stringMatching(/[/\\]dist[/\\]cli[/\\]index\.js$/),
      'mcp',
    ];
    expect(reasonixArgs()).toEqual([
      ['mcp', 'get', 'gitnexus'],
      ['mcp', 'add', 'gitnexus', '--', ...launcher],
    ]);
    expect(await userServers()).toEqual({
      sibling,
      gitnexus: { command: launcher[0], args: launcher.slice(1) },
    });
    expect((await fs.readdir(home, { recursive: true })).sort()).toEqual(editorFiles.sort());
    await expect(fs.readFile(projectConfig, 'utf8')).resolves.toBe(projectBytes);
  });

  it('reports the Reasonix removal in preview without writing either configuration', async () => {
    const before = JSON.stringify({ mcpServers: { sibling, gitnexus: globalServer } });
    await fs.writeFile(userConfig, before);
    await uninstallCommand();

    expect(logOutput()).toContain('Would remove:');
    expect(logOutput()).toContain('Reasonix MCP server in user configuration');
    expect(reasonixArgs()).toEqual([['mcp', 'get', 'gitnexus']]);
    const options = reasonixCalls()[0][2];
    expect(options.env.REASONIX_STATE_HOME).toBe(options.cwd);
    expect(options.env.REASONIX_CACHE_HOME).toBe(options.cwd);
    await expect(fs.readFile(userConfig, 'utf8')).resolves.toBe(before);
    await expect(fs.readFile(projectConfig, 'utf8')).resolves.toBe(projectBytes);
  });

  it('removes only the GitNexus user entry on forced uninstall', async () => {
    await fs.writeFile(
      userConfig,
      JSON.stringify({ mcpServers: { sibling, gitnexus: globalServer } }),
    );
    await uninstallCommand({ force: true });

    expect(logOutput()).toContain('Removed:');
    expect(logOutput()).toContain('Reasonix MCP server in user configuration');
    expect(reasonixArgs()).toEqual([
      ['mcp', 'get', 'gitnexus'],
      ['mcp', 'remove', 'gitnexus'],
    ]);
    expect(await userServers()).toEqual({ sibling });
    await expect(fs.readFile(projectConfig, 'utf8')).resolves.toBe(projectBytes);
  });

  it.each([false, true])('reports missing Reasonix as skipped (force=%s)', async (force) => {
    reasonixAvailable = false;
    const before = JSON.stringify({ mcpServers: { sibling, gitnexus: globalServer } });
    await fs.writeFile(userConfig, before);
    await uninstallCommand({ force });

    expect(reasonixArgs()).toEqual([['mcp', 'get', 'gitnexus']]);
    expect(logOutput()).toMatch(/Skipped:[\s\S]*Reasonix MCP \(Reasonix CLI not on PATH\)/);
    expect(logOutput()).not.toContain('Reasonix MCP server in user configuration');
    expect(process.exitCode).toBeUndefined();
    await expect(fs.readFile(userConfig, 'utf8')).resolves.toBe(before);
    await expect(fs.readFile(projectConfig, 'utf8')).resolves.toBe(projectBytes);
  });
});
