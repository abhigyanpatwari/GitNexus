import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _captureLogger } from '../../src/core/logger.js';

const initMock = vi.fn();
const groupStatusMock = vi.fn();
const disposeMock = vi.fn();

vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    init = initMock;
    dispose = disposeMock;
    getGroupService() {
      return { groupStatus: groupStatusMock };
    }
  },
}));

describe('group status CLI when the service reports an error', () => {
  let home: string;
  let previousHome: string | undefined;
  let previousExitCode: typeof process.exitCode;
  let logs: ReturnType<typeof _captureLogger>;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-status-cli-'));
    previousHome = process.env.GITNEXUS_HOME;
    previousExitCode = process.exitCode;
    process.env.GITNEXUS_HOME = home;
    initMock.mockReset().mockResolvedValue(true);
    groupStatusMock.mockReset();
    disposeMock.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    logs = _captureLogger();
  });

  afterEach(() => {
    logs.restore();
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
    if (previousHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const runStatus = async (name: string): Promise<void> => {
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);
    await program.parseAsync(['node', 'gitnexus', 'group', 'status', name]);
  };

  it('prints the error and nothing of the report, fails, and releases the backend', async () => {
    groupStatusMock.mockResolvedValue({ error: 'Group "team" not found.' });

    await runStatus('team');

    expect(logs.records().map((record) => [record.level, record.msg])).toEqual([
      [50, 'Group "team" not found.'],
    ]);
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(disposeMock).toHaveBeenCalledOnce();
  });

  it('control: a status the service could build is still printed under its header', async () => {
    groupStatusMock.mockResolvedValue({ repos: {}, missingRepos: [], unreadableRepos: [] });

    await runStatus('team');

    expect(vi.mocked(console.log).mock.calls[0]).toEqual(['Group: team (never synced)\n']);
    expect(logs.records()).toEqual([]);
    expect(process.exitCode).toBe(previousExitCode);
    expect(disposeMock).toHaveBeenCalledOnce();
  });
});
