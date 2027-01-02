import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const INVALID = '../team';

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

const groupProgram = async (stderr: string[] = []) => {
  const { registerGroupCommands } = await import('../../src/cli/group.js');
  const output = {
    writeErr(text: string) {
      stderr.push(text);
    },
  };
  const program = new Command().exitOverride().configureOutput(output);
  registerGroupCommands(program);
  for (const command of program.commands) {
    command.exitOverride().configureOutput(output);
    for (const sub of command.commands) {
      sub.exitOverride().configureOutput(output);
    }
  }
  return program;
};

const runGroup = async (args: string[], stderr?: string[]): Promise<void> => {
  const program = await groupProgram(stderr);
  await program.parseAsync(['node', 'gitnexus', 'group', ...args]);
};

describe('group subcommands given a name that cannot name a group', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-name-cli-'));
    previousHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = home;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('checks the name argument of every registered group command', async () => {
    const program = await groupProgram();
    const group = program.commands.find((command) => command.name() === 'group');
    expect(group?.commands.map((command) => command.name()).sort()).toEqual(
      COMMANDS.map(([name]) => name).sort(),
    );
  });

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

    const stderr: string[] = [];
    await expect(runGroup(['create', 'team'], stderr)).rejects.toMatchObject({ exitCode: 1 });
    expect(stderr.join('')).toBe('error: Group "team" already exists. Use --force to overwrite.\n');
    expect(console.log).not.toHaveBeenCalled();
    expect(fs.readFileSync(groupFile, 'utf8')).toBe('version: 1\nname: team\nrepos: {}\n');
  });
  it('treats an empty list argument as omitted but rejects an empty required name', async () => {
    await runGroup(['list', '']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No groups configured'));
    const stderr: string[] = [];
    await expect(runGroup(['create', ''], stderr)).rejects.toMatchObject({ exitCode: 1 });
    expect(stderr.join('')).toContain('Invalid group name');
    expect(fs.existsSync(path.join(home, 'groups'))).toBe(false);
  });
  it('keeps embedded line breaks in one diagnostic', async () => {
    const stderr: string[] = [];
    await expect(runGroup(['list', 'bad\nname'], stderr)).rejects.toMatchObject({ exitCode: 1 });
    expect(stderr.join('')).toMatch(/^error: Invalid group name "bad name".*\n$/);
  });
});
