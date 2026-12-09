import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _captureLogger } from '../../src/core/logger.js';

const COMMANDS = [
  { command: 'list', args: (name: string) => ['list', name] },
  { command: 'sync', args: (name: string) => ['sync', name] },
  { command: 'add', args: (name: string) => ['add', name, 'app/extra', 'extra-repo'] },
  { command: 'remove', args: (name: string) => ['remove', name, 'app/backend'] },
];

describe('group list, sync, add and remove when no group is configured under the name', () => {
  let home: string;
  let previousHome: string | undefined;
  let previousExitCode: typeof process.exitCode;
  let logs: ReturnType<typeof _captureLogger>;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-unknown-cli-'));
    previousHome = process.env.GITNEXUS_HOME;
    previousExitCode = process.exitCode;
    process.env.GITNEXUS_HOME = home;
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

  const runGroup = async (args: string[]): Promise<void> => {
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);
    await program.parseAsync(['node', 'gitnexus', 'group', ...args]);
  };

  it.each(COMMANDS)(
    '$command reports the name, prints nothing else and fails',
    async ({ args }) => {
      await runGroup(args('team'));

      expect(logs.records().map((record) => [record.level, record.msg])).toEqual([
        [50, 'Group "team" not found. Run `gitnexus group list` to see configured groups.'],
      ]);
      expect(console.log).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(fs.existsSync(path.join(home, 'groups'))).toBe(false);
    },
  );

  it.each(COMMANDS)('$command still throws on a group file it cannot parse', async ({ args }) => {
    // Only a missing group is reported in a sentence: a file that is there and
    // does not parse must not read as a group that is not configured.
    const groupDir = path.join(home, 'groups', 'team');
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'group.yaml'), 'repos: [unclosed\n', 'utf8');

    await expect(runGroup(args('team'))).rejects.toMatchObject({ name: 'YAMLException' });

    expect(logs.records()).toEqual([]);
    expect(process.exitCode).toBe(previousExitCode);
  });
});
