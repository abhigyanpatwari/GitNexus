import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _captureLogger } from '../../src/core/logger.js';

const INVALID = '../team';

// Every group subcommand takes the group name first.
const COMMANDS: string[][] = [
  ['create', INVALID],
  ['add', INVALID, 'app/extra', 'extra-repo'],
  ['remove', INVALID, 'app/backend'],
  ['list', INVALID],
  ['status', INVALID],
  ['sync', INVALID],
  ['impact', INVALID, '--target', 'main', '--repo', 'app/backend'],
  ['query', INVALID, 'login'],
  ['contracts', INVALID],
];

describe('group subcommands given a name that cannot name a group', () => {
  let home: string;
  let previousHome: string | undefined;
  let previousExitCode: typeof process.exitCode;
  let logs: ReturnType<typeof _captureLogger>;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-name-cli-'));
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

  const runGroup = async (args: string[], stderr: string[] = []): Promise<void> => {
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command()
      .exitOverride()
      .configureOutput({ writeErr: (text) => void stderr.push(text) });
    registerGroupCommands(program);
    for (const command of program.commands) {
      command.exitOverride().configureOutput({ writeErr: (text) => void stderr.push(text) });
      for (const sub of command.commands) {
        sub.exitOverride().configureOutput({ writeErr: (text) => void stderr.push(text) });
      }
    }
    await program.parseAsync(['node', 'gitnexus', 'group', ...args]);
  };

  it.each(COMMANDS)(
    '%s reports the name as an argument error, not a stack trace',
    async (...args) => {
      const stderr: string[] = [];
      const error = await runGroup(args, stderr).catch((caught: unknown) => caught);

      // Commander's own argument errors print one line and exit 1.
      expect(error).toBeInstanceOf(CommanderError);
      expect(error).toMatchObject({ exitCode: 1 });
      expect(stderr.join('')).toBe(
        `error: Invalid group name "${INVALID}". Names must start with a letter or digit and contain only [a-zA-Z0-9_-].\n`,
      );
      expect(console.log).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(home, 'groups'))).toBe(false);
    },
  );

  it('create reports an existing group in a sentence and leaves it untouched', async () => {
    const groupFile = path.join(home, 'groups', 'team', 'group.yaml');
    fs.mkdirSync(path.dirname(groupFile), { recursive: true });
    fs.writeFileSync(groupFile, 'version: 1\nname: team\nrepos: {}\n', 'utf8');

    await runGroup(['create', 'team']);

    expect(logs.records().map((record) => [record.level, record.msg])).toEqual([
      [50, 'Group "team" already exists. Use --force to overwrite.'],
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    expect(fs.readFileSync(groupFile, 'utf8')).toBe('version: 1\nname: team\nrepos: {}\n');
  });
});
