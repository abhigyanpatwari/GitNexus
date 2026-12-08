import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReasonixLauncher, manageReasonixMcp } from '../../src/cli/reasonix-mcp.js';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));

const launcher = ['node', '/path with spaces/gitnexus.js', 'mcp'];

describe('Reasonix MCP configuration', () => {
  let servers: Map<string, string[]>;

  beforeEach(() => {
    servers = new Map([['existing-server', ['node', 'existing.mjs']]]);
    execFile.mockReset().mockImplementation((binary, argv, options, done) => {
      expect(binary).toBe(process.platform === 'win32' ? 'reasonix.exe' : 'reasonix');
      expect(existsSync(path.join(options.cwd, '.git'))).toBe(true);
      const [, action, server, ...launch] = argv;
      if (action === 'get' && !servers.has(server)) {
        done(
          Object.assign(new Error('missing server'), {
            code: 1,
            stderr: 'no MCP server named "gitnexus" in config\n',
          }),
        );
      } else {
        if (action === 'add') servers.set(server, launch.slice(1));
        if (action === 'remove') servers.delete(server);
        done(null, '', '');
      }
    });
  });

  it('installs once and removes only GitNexus, preserving sibling servers', async () => {
    const install = vi.fn(() => launcher);
    expect(await manageReasonixMcp({ install })).toBe('installed');
    expect(await manageReasonixMcp({ install })).toBe('existing');
    expect(install).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[1][1]).toEqual(['mcp', 'add', 'gitnexus', '--', ...launcher]);
    expect(await manageReasonixMcp('preview')).toBe('existing');
    expect(servers.get('gitnexus')).toEqual(launcher);
    expect(await manageReasonixMcp('remove')).toBe('removed');
    expect(await manageReasonixMcp('remove')).toBe('absent');
    expect([...servers]).toEqual([['existing-server', ['node', 'existing.mjs']]]);
    expect(existsSync(execFile.mock.calls[0][2].cwd)).toBe(false);
  });

  it('registers the installed CLI in an npm exec cache as a separate path argument', () => {
    const cachedPackage = path.join(
      os.tmpdir(),
      'npm cache',
      '_npx',
      'hash',
      'node_modules',
      'gitnexus',
    );
    expect(buildReasonixLauncher(path.join(cachedPackage, 'dist', 'cli'))).toEqual([
      process.execPath,
      path.join(cachedPackage, 'dist', 'cli', 'index.js'),
      'mcp',
    ]);
  });

  it('preserves a pre-existing GitNexus command', async () => {
    servers.set('gitnexus', ['custom-gitnexus', 'mcp']);
    const install = vi.fn(() => launcher);
    expect(await manageReasonixMcp({ install })).toBe('existing');
    expect(install).not.toHaveBeenCalled();
    expect(servers.get('gitnexus')).toEqual(['custom-gitnexus', 'mcp']);
  });

  it('skips a missing Reasonix CLI without resolving the launcher', async () => {
    execFile.mockImplementationOnce((_binary, _argv, _options, done) => {
      done(Object.assign(new Error('not found'), { code: 'ENOENT' }));
    });
    const install = vi.fn(() => launcher);
    expect(await manageReasonixMcp({ install })).toBe('unavailable');
    expect(install).not.toHaveBeenCalled();
  });

  it('does not write when Reasonix reports a config error', async () => {
    execFile.mockImplementationOnce((_binary, _argv, _options, done) => {
      done(Object.assign(new Error('invalid config'), { code: 1, stderr: 'invalid config.toml' }));
    });
    await expect(manageReasonixMcp({ install: () => launcher })).rejects.toThrow(
      'Could not read MCP configuration',
    );
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});
